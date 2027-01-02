use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::ffi::OsStr;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use rusqlite::{params_from_iter, types::ValueRef, Connection, OpenFlags};
use serde_json::{json, Map, Value};

use crate::protocol::{LoadedSubagentSession, SubagentSummary};

const MAX_TRANSCRIPT_BYTES: u64 = 2 * 1024 * 1024;
const MAX_STATUS_TRANSCRIPT_BYTES: u64 = 32 * 1024;
const MAX_HEAD_TRANSCRIPT_BYTES: u64 = 256 * 1024;
const MAX_HEAD_SCAN_LINES: usize = 8;
const MAX_BOARD_BYTES: u64 = 1024 * 1024;
const MAX_TEXT_BYTES: usize = 32 * 1024;
const MAX_ARG_BYTES: usize = 16 * 1024;
const MAX_ACTIVITY_BYTES: usize = 140;
const MAX_UPDATES: usize = 800;
const MAX_META_CACHE_ENTRIES: usize = 64;
const MAX_LOAD_CACHE_ENTRIES: usize = 16;

pub(crate) fn brain_root() -> Option<PathBuf> {
    dirs::home_dir().map(|home| home.join(".gemini/antigravity-cli/brain"))
}

fn is_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                *byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

fn canonical_parent(root: &Path, parent_id: &str) -> Option<(PathBuf, PathBuf)> {
    if !is_uuid(parent_id) {
        return None;
    }
    let root = fs::canonicalize(root).ok()?;
    let parent = fs::canonicalize(root.join(parent_id)).ok()?;
    (parent.parent() == Some(root.as_path())
        && parent.file_name().and_then(|name| name.to_str()) == Some(parent_id)
        && parent.is_dir())
    .then_some((root, parent))
}

fn safe_path(parent: &Path, relative: impl AsRef<Path>) -> Option<PathBuf> {
    let path = fs::canonicalize(parent.join(relative)).ok()?;
    path.starts_with(parent).then_some(path)
}

fn read_json(path: &Path) -> Option<Value> {
    let bytes = fs::read(path).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn generated_dir(parent: &Path) -> Option<PathBuf> {
    safe_path(parent, ".system_generated").filter(|path| path.is_dir())
}

fn swarm_dir(parent: &Path) -> Option<PathBuf> {
    let generated = generated_dir(parent)?;
    safe_path(&generated, "swarm").filter(|path| path.is_dir())
}

pub fn is_swarm(root: &Path, parent: &str) -> bool {
    canonical_parent(root, parent)
        .and_then(|(_, parent)| swarm_dir(&parent))
        .is_some()
}

fn read_tail_lines(path: &Path, limit: u64) -> Vec<Value> {
    let Ok(mut file) = File::open(path) else {
        return Vec::new();
    };
    let Ok(length) = file.metadata().map(|metadata| metadata.len()) else {
        return Vec::new();
    };
    let start = length.saturating_sub(limit);
    if file.seek(SeekFrom::Start(start)).is_err() {
        return Vec::new();
    }
    let mut bytes = Vec::new();
    if file.take(limit).read_to_end(&mut bytes).is_err() {
        return Vec::new();
    }
    if start > 0 {
        let Some(first_newline) = bytes.iter().position(|byte| *byte == b'\n') else {
            return Vec::new();
        };
        bytes.drain(..=first_newline);
    }
    if !bytes.ends_with(b"\n") {
        let Some(last_newline) = bytes.iter().rposition(|byte| *byte == b'\n') else {
            return Vec::new();
        };
        bytes.truncate(last_newline + 1);
    }
    String::from_utf8_lossy(&bytes)
        .lines()
        .filter_map(|line| serde_json::from_str(line).ok())
        .filter(Value::is_object)
        .collect()
}

fn status_value(raw: &str) -> Option<&'static str> {
    let value = raw.to_ascii_lowercase();
    if value.contains("killed")
        || value.contains("stopped")
        || value.contains("cancelled")
        || value.contains("canceled")
        || value.contains("interrupted")
    {
        Some("interrupted")
    } else if value.contains("failed") || value.contains("error") {
        Some("failed")
    } else if value.contains("completed") || value == "done" || value.ends_with("_done") {
        Some("completed")
    } else if value.contains("waiting") || value.contains("parked") || value.contains("idle") {
        Some("waiting")
    } else if value.contains("running")
        || value.contains("alive")
        || value.contains("in_progress")
        || value.contains("pending")
        || value.contains("generating")
        || value.contains("streaming")
    {
        Some("running")
    } else {
        None
    }
}

fn status_from_object(value: &Value) -> Option<&'static str> {
    let mut nonterminal = None;
    for key in ["phase", "status", "state"] {
        if let Some(raw) = value.get(key).and_then(Value::as_str) {
            if let Some(status) = status_value(raw) {
                if matches!(status, "interrupted" | "failed" | "completed") {
                    return Some(status);
                }
                nonterminal.get_or_insert(status);
            }
        }
    }
    nonterminal
}

fn member_status(member: Option<&Value>, metadata: Option<&Value>) -> &'static str {
    if let Some(member) = member {
        if member.get("killed").and_then(Value::as_bool) == Some(true)
            || member.get("stopped").and_then(Value::as_bool) == Some(true)
        {
            return "interrupted";
        }
    }
    let member_status = member.and_then(status_from_object);
    let metadata_status = metadata.and_then(status_from_object);
    for status in [member_status, metadata_status].into_iter().flatten() {
        if matches!(status, "interrupted" | "failed" | "completed") {
            return status;
        }
    }
    member_status.or(metadata_status).unwrap_or("running")
}

fn descriptor_text<'a>(metadata: &'a Value, key: &str) -> Option<&'a str> {
    metadata
        .get("subagentDescriptor")
        .and_then(|descriptor| descriptor.get(key))
        .and_then(Value::as_str)
}

fn descriptor_name(metadata: &Value) -> Option<String> {
    descriptor_text(metadata, "role")
        .map(str::trim)
        .filter(|role| !role.is_empty())
        .map(|role| {
            role.rsplit_once('(')
                .and_then(|(prefix, tail)| {
                    let prefix_lower = prefix.trim().to_ascii_lowercase();
                    let is_swarm_wrapper =
                        prefix_lower.contains("swarm") || prefix_lower == "worker";
                    is_swarm_wrapper.then(|| tail.strip_suffix(')')).flatten()
                })
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .unwrap_or(role)
                .to_owned()
        })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FileSig {
    len: u64,
    modified_nanos: u128,
    #[cfg(unix)]
    ino: u64,
}

fn file_sig(path: &Path) -> Option<FileSig> {
    let meta = fs::metadata(path).ok()?;
    let modified_nanos = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    #[cfg(unix)]
    let ino = {
        use std::os::unix::fs::MetadataExt;
        meta.ino()
    };
    Some(FileSig {
        len: meta.len(),
        modified_nanos,
        #[cfg(unix)]
        ino,
    })
}

fn sig_modified_ms(sig: FileSig) -> Option<u64> {
    if sig.modified_nanos == 0 {
        return None;
    }
    u64::try_from(sig.modified_nanos / 1_000_000).ok()
}

fn parse_rfc3339_ms(raw: &str) -> Option<u64> {
    let bytes = raw.trim().as_bytes();
    if bytes.len() < 20 || bytes[4] != b'-' || bytes[7] != b'-' || !matches!(bytes[10], b'T' | b't' | b' ')
        || bytes[13] != b':' || bytes[16] != b':'
    {
        return None;
    }
    let digit2 = |i: usize| -> Option<i64> {
        let a = bytes.get(i)?.checked_sub(b'0')?;
        let b = bytes.get(i + 1)?.checked_sub(b'0')?;
        (a <= 9 && b <= 9).then_some(i64::from(a) * 10 + i64::from(b))
    };
    let year = digit2(0)? * 100 + digit2(2)?;
    let month = digit2(5)?;
    let day = digit2(8)?;
    let hour = digit2(11)?;
    let minute = digit2(14)?;
    let second = digit2(17)?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    let mut pos = 19;
    let mut millis: i64 = 0;
    if bytes.get(pos) == Some(&b'.') {
        pos += 1;
        let frac_start = pos;
        let mut scale = 100;
        while let Some(&ch) = bytes.get(pos) {
            if !ch.is_ascii_digit() {
                break;
            }
            if scale > 0 {
                millis += i64::from(ch - b'0') * scale;
                scale /= 10;
            }
            pos += 1;
        }
        if pos == frac_start {
            return None;
        }
    }
    let tz_offset_secs: i64 = match bytes.get(pos)? {
        b'Z' | b'z' => {
            if pos + 1 != bytes.len() {
                return None;
            }
            0
        }
        sign @ (b'+' | b'-') => {
            if pos + 6 != bytes.len() || bytes[pos + 3] != b':' {
                return None;
            }
            let tz_h = digit2(pos + 1)?;
            let tz_m = digit2(pos + 4)?;
            if tz_h > 23 || tz_m > 59 {
                return None;
            }
            let total = tz_h * 3600 + tz_m * 60;
            if *sign == b'+' { total } else { -total }
        }
        _ => return None,
    };
    // Howard Hinnant civil-from-days inverse: days since 1970-01-01.
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let m = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * m + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let secs = days
        .checked_mul(86_400)?
        .checked_add(hour * 3600 + minute * 60 + second)?
        .checked_sub(tz_offset_secs)?;
    let total_ms = secs.checked_mul(1000)?.checked_add(millis)?;
    u64::try_from(total_ms).ok()
}

fn record_created_at_ms(record: &Value) -> Option<u64> {
    record
        .get("created_at")
        .or_else(|| record.get("createdAt"))
        .and_then(Value::as_str)
        .and_then(parse_rfc3339_ms)
}

fn canonical_child(root: &Path, child: &str) -> Option<(PathBuf, PathBuf)> {
    if !is_uuid(child) {
        return None;
    }
    let root = fs::canonicalize(root).ok()?;
    let child_dir = fs::canonicalize(root.join(child)).ok()?;
    (child_dir.parent() == Some(root.as_path())
        && child_dir.file_name().and_then(|name| name.to_str()) == Some(child)
        && child_dir.is_dir())
    .then_some((root, child_dir))
}

fn session_transcript(root: &Path, session: &str) -> Option<PathBuf> {
    let (_, child_dir) = canonical_child(root, session)?;
    let transcript = safe_path(&child_dir, ".system_generated/logs/transcript.jsonl");
    let full = safe_path(&child_dir, ".system_generated/logs/transcript_full.jsonl");
    transcript
        .filter(|path| path.is_file())
        .or_else(|| full.filter(|path| path.is_file()))
}

// Some Antigravity versions record transient API failures in the local
// transcript without sending an ACP update. Only inspect new, complete rows
// for this prompt. Never forward transcript text or a provider error.
pub(crate) struct RetryProbe {
    root: PathBuf,
    session: String,
    offset: u64,
}

impl RetryProbe {
    pub(crate) fn new(root: PathBuf, session: String) -> Option<Self> {
        if !is_uuid(&session) {
            return None;
        }
        let offset = session_transcript(&root, &session)
            .and_then(|path| file_sig(&path))
            .map_or(0, |sig| sig.len);
        Some(Self { root, session, offset })
    }

    pub(crate) fn poll(&mut self) -> Option<Value> {
        let path = session_transcript(&self.root, &self.session)?;
        let len = file_sig(&path)?.len;
        if len <= self.offset {
            self.offset = len;
            return None;
        }
        let start = self.offset.max(len.saturating_sub(MAX_STATUS_TRANSCRIPT_BYTES));
        let (records, consumed) = read_lines_from_offset(&path, start, MAX_STATUS_TRANSCRIPT_BYTES, len)?;
        self.offset = consumed;
        let mut recovered = false;
        let record = records.iter().rev().take_while(|row| row["type"] != "USER_INPUT").find(|row| {
            if matches!(row["type"].as_str(), Some("PLANNER_RESPONSE" | "GENERIC")) {
                recovered = true;
            }
            row["type"] == "ERROR_MESSAGE"
        })?;
        let text = record_error_text(record)?.trim();
        let (number, message) = text.strip_prefix("API error (attempt ")?.split_once("):")?;
        let attempt = number.parse::<u32>().ok().filter(|n| *n > 0)?;
        let mut update = json!({ "sessionUpdate": "api_retry", "attempt": attempt });
        let message = message.to_ascii_lowercase();
        if recovered {
            update["recovered"] = json!(true);
        }
        if ["rate limit", "rate_limit", "overloaded", "too many requests"]
            .iter().any(|word| message.contains(word))
        {
            update["error"] = json!("overloaded");
        } else if ["unexpected eof", "connection", "timeout", "timed out", "network"]
            .iter().any(|word| message.contains(word))
        {
            update["error"] = json!("connection");
        }
        Some(update)
    }
}

/// Extracts delegated task/message content from a `SYSTEM_MESSAGE` sent by `parent_id`.
/// Regular system notices (`sender=system`, raw system prompts) return `None`.
fn extract_parent_system_message<'a>(record: &'a Value, parent_id: &str) -> Option<&'a str> {
    if record.get("type").and_then(Value::as_str) != Some("SYSTEM_MESSAGE") {
        return None;
    }
    let text = record_text(record)?;
    let expected_sender = format!("sender={parent_id}");
    for (idx, _) in text.match_indices("<SYSTEM_MESSAGE>") {
        let after = &text[idx + "<SYSTEM_MESSAGE>".len()..];
        let block_end = after
            .find("</SYSTEM_MESSAGE>")
            .into_iter()
            .chain(after.find("<SYSTEM_MESSAGE>"))
            .min()
            .unwrap_or(after.len());
        let block = &after[..block_end];
        let trimmed = block.trim_start();
        let Some(msg_line) = trimmed.strip_prefix("[Message]") else {
            continue;
        };
        let msg_line = msg_line.trim_start();
        let marker = "content=";
        let Some(content_pos) = msg_line.find(marker) else {
            continue;
        };
        let header = &msg_line[..content_pos];
        if header.contains('\n') || !header.split_whitespace().any(|token| token == expected_sender)
        {
            continue;
        }
        let content = msg_line[content_pos + marker.len()..].trim();
        if !content.is_empty() {
            return Some(content);
        }
    }
    None
}

fn path_leaf(path: &str) -> &str {
    let trimmed = path.trim().trim_end_matches(['/', '\\']);
    trimmed
        .rsplit(['/', '\\'])
        .next()
        .filter(|leaf| !leaf.is_empty())
        .unwrap_or(trimmed)
}

fn compact_line(text: &str, max_bytes: usize) -> Option<String> {
    let line = text
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())?;
    let collapsed = line.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return None;
    }
    if collapsed.len() <= max_bytes {
        return Some(collapsed);
    }
    let capped = capped_string(&collapsed, max_bytes.saturating_sub(3));
    Some(format!("{}…", capped.trim_end()))
}

fn activity_for_tool_call(call: &Value) -> Option<String> {
    let name = call.get("name").and_then(Value::as_str)?.trim();
    if name.is_empty() {
        return None;
    }
    let args = call.get("args").and_then(Value::as_object);
    let str_arg = |keys: &[&str]| -> Option<&str> {
        let map = args?;
        keys.iter()
            .find_map(|key| map.get(*key).and_then(Value::as_str))
            .map(str::trim)
            .filter(|value| !value.is_empty())
    };
    let text = match name {
        "read_file" => str_arg(&["Path", "path"])
            .map(|p| format!("读取 {}", path_leaf(p)))
            .unwrap_or_else(|| "读取文件".to_owned()),
        "edit_file" => str_arg(&["Path", "path"])
            .map(|p| format!("编辑 {}", path_leaf(p)))
            .unwrap_or_else(|| "编辑文件".to_owned()),
        "write_file" => str_arg(&["Path", "path"])
            .map(|p| format!("写入 {}", path_leaf(p)))
            .unwrap_or_else(|| "写入文件".to_owned()),
        "run_command" => str_arg(&["toolSummary", "CommandLine", "command"])
            .and_then(|summary| compact_line(summary, 96))
            .map(|summary| format!("执行 {summary}"))
            .unwrap_or_else(|| "执行命令".to_owned()),
        "grep_search" | "search_web" | "find_by_name" => str_arg(&["Query", "query", "Pattern", "pattern"])
            .and_then(|q| compact_line(q, 80))
            .map(|q| format!("搜索 {q}"))
            .unwrap_or_else(|| "搜索代码".to_owned()),
        "read_url_content" | "web_fetch" => str_arg(&["Url", "url"])
            .and_then(|u| compact_line(u, 80))
            .map(|u| format!("获取 {u}"))
            .unwrap_or_else(|| "获取网页".to_owned()),
        "send_message" => "汇报结果".to_owned(),
        "post_message" => "同步进展".to_owned(),
        "swarm_wait" => "等待消息".to_owned(),
        "read_board" => "查看消息板".to_owned(),
        _ => format!("调用 {}", capped_string(name, 64)),
    };
    Some(capped_string(&text, MAX_ACTIVITY_BYTES))
}

#[derive(Debug, Clone)]
struct TranscriptMeta {
    first_created_at_ms: Option<u64>,
    prompt: Option<String>,
    model: Option<String>,
    tail_status: Option<&'static str>,
    tail_awaiting_response: bool,
    latest_activity: Option<String>,
    updated_at_ms: Option<u64>,
}

struct CachedMetaEntry {
    sig: FileSig,
    access: u64,
    head_resolved: bool,
    meta: TranscriptMeta,
}

#[derive(Default)]
struct MetaCache {
    seq: u64,
    entries: HashMap<(PathBuf, String, bool), CachedMetaEntry>,
}

fn meta_cache() -> &'static Mutex<MetaCache> {
    static CACHE: OnceLock<Mutex<MetaCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(MetaCache::default()))
}

fn read_head_meta(path: &Path, parent_id: &str) -> (Option<u64>, Option<String>, bool) {
    let Ok(file) = File::open(path) else {
        return (None, None, false);
    };
    let mut reader = BufReader::new(file);
    let mut remaining = MAX_HEAD_TRANSCRIPT_BYTES;
    let mut bytes = Vec::new();
    let mut first_created_at_ms: Option<u64> = None;
    let mut prompt: Option<String> = None;
    let mut parsed_any = false;

    for _ in 0..MAX_HEAD_SCAN_LINES {
        if remaining == 0 {
            break;
        }
        bytes.clear();
        let Ok(n) = Read::take(&mut reader, remaining).read_until(b'\n', &mut bytes) else {
            break;
        };
        if n == 0 || !bytes.ends_with(b"\n") {
            break;
        }
        remaining = remaining.saturating_sub(n as u64);
        let Ok(record) = serde_json::from_slice::<Value>(&bytes) else {
            continue;
        };
        if !record.is_object() {
            continue;
        }
        parsed_any = true;
        if first_created_at_ms.is_none() {
            first_created_at_ms = record_created_at_ms(&record);
        }
        if prompt.is_none() {
            prompt = extract_parent_system_message(&record, parent_id)
                .or_else(|| {
                    (record.get("type").and_then(Value::as_str) == Some("USER_INPUT"))
                        .then(|| record_text(&record))
                        .flatten()
                })
                .map(|text| capped_string(text.trim(), 4096))
                .filter(|text| !text.is_empty());
        }
        if first_created_at_ms.is_some() && prompt.is_some() {
            break;
        }
    }

    (first_created_at_ms, prompt, parsed_any)
}

fn analyze_tail_records(
    records: &[Value],
    parent_id: &str,
) -> (Option<String>, Option<&'static str>, bool, Option<String>, Option<u64>) {
    let mut model: Option<String> = None;
    let mut last_created_at_ms: Option<u64> = None;
    let mut tail_status: Option<&'static str> = None;
    let mut tail_awaiting_response = false;
    let mut latest_activity: Option<String> = None;

    for record in records.iter().rev() {
        if last_created_at_ms.is_none() {
            last_created_at_ms = record_created_at_ms(record);
        }
        let kind = record.get("type").and_then(Value::as_str).unwrap_or_default();
        if model.is_none() && kind == "PLANNER_RESPONSE" {
            model = record
                .get("model")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(|value| capped_string(value, 128));
        }

        let parent_message = extract_parent_system_message(record, parent_id);
        let relevant = parent_message.is_some()
            || (!is_internal_type(kind) && matches!(kind, "USER_INPUT" | "PLANNER_RESPONSE" | "GENERIC" | "ERROR_MESSAGE"));
        if !relevant {
            continue;
        }

        if tail_status.is_none() {
            tail_status = Some(classify_tail_record(record, kind));
            tail_awaiting_response = parent_message.is_some() || kind == "USER_INPUT";
        }
        if latest_activity.is_none() {
            latest_activity = activity_from_record(record, kind);
        }
        if model.is_some() && last_created_at_ms.is_some() && tail_status.is_some() && latest_activity.is_some() {
            break;
        }
    }

    (model, tail_status, tail_awaiting_response, latest_activity, last_created_at_ms)
}

fn classify_tail_record(record: &Value, kind: &str) -> &'static str {
    let raw_status = record.get("status").and_then(Value::as_str).unwrap_or_default();
    let parsed_status = status_value(raw_status);
    match kind {
        "ERROR_MESSAGE" => "failed",
        "PLANNER_RESPONSE" => {
            if matches!(parsed_status, Some("failed")) {
                return "failed";
            }
            if matches!(parsed_status, Some("interrupted")) {
                return "interrupted";
            }
            let tool_calls = record.get("tool_calls").and_then(Value::as_array);
            if let Some(calls) = tool_calls.filter(|calls| !calls.is_empty()) {
                if calls
                    .last()
                    .and_then(|call| call.get("name"))
                    .and_then(Value::as_str)
                    == Some("swarm_wait")
                {
                    "waiting"
                } else {
                    "running"
                }
            } else if parsed_status == Some("completed") || raw_status.trim().is_empty() {
                "completed"
            } else {
                "running"
            }
        }
        "GENERIC" => {
            // A GENERIC record is a tool result; the child is running until the next PLANNER_RESPONSE
            // unless the tool call itself was interrupted/failed and followed by nothing else.
            // Wait: if the preceding PLANNER_RESPONSE was `swarm_wait`, let the caller check that via
            // scanning non-GENERIC records for swarm workers.
            if matches!(parsed_status, Some("interrupted")) {
                "interrupted"
            } else {
                "running"
            }
        }
        _ => "running",
    }
}

fn record_error_text(record: &Value) -> Option<&str> {
    record_text(record)
        .filter(|text| !text.trim().is_empty())
        .or_else(|| record.get("error").and_then(Value::as_str))
}

fn activity_from_record(record: &Value, kind: &str) -> Option<String> {
    match kind {
        "PLANNER_RESPONSE" => {
            if matches!(
                record
                    .get("status")
                    .and_then(Value::as_str)
                    .and_then(status_value),
                Some("failed")
            ) {
                return record_error_text(record)
                    .and_then(|text| compact_line(text, MAX_ACTIVITY_BYTES))
                    .or_else(|| Some("执行出错".to_owned()));
            }
            if let Some(call) = record
                .get("tool_calls")
                .and_then(Value::as_array)
                .and_then(|calls| calls.last())
            {
                if let Some(activity) = activity_for_tool_call(call) {
                    return Some(activity);
                }
            }
            if let Some(text) = record_text(record) {
                if let Some(line) = compact_line(text, MAX_ACTIVITY_BYTES) {
                    return Some(line);
                }
            }
            if record
                .get("thinking")
                .and_then(Value::as_str)
                .is_some_and(|t| !t.trim().is_empty())
            {
                return Some("思考中…".to_owned());
            }
            None
        }
        "ERROR_MESSAGE" => record_error_text(record)
            .and_then(|text| compact_line(text, MAX_ACTIVITY_BYTES))
            .or_else(|| Some("执行出错".to_owned())),
        _ => None,
    }
}

fn latest_planner_wait_in_records(records: &[Value], parent_id: &str) -> bool {
    records
        .iter()
        .rev()
        .find(|record| {
            let kind = record.get("type").and_then(Value::as_str).unwrap_or_default();
            extract_parent_system_message(record, parent_id).is_some()
                || (!is_internal_type(kind) && kind != "GENERIC")
        })
        .is_some_and(|record| {
            record.get("type").and_then(Value::as_str) == Some("PLANNER_RESPONSE")
                && record
                    .get("tool_calls")
                    .and_then(Value::as_array)
                    .and_then(|calls| calls.last())
                    .and_then(|call| call.get("name"))
                    .and_then(Value::as_str)
                    == Some("swarm_wait")
        })
}

fn read_transcript_meta(path: &Path, parent_id: &str, is_swarm_member: bool) -> Option<TranscriptMeta> {
    let sig = file_sig(path)?;
    let key = (path.to_path_buf(), parent_id.to_owned(), is_swarm_member);
    let mut cached_head: Option<(Option<u64>, Option<String>)> = None;
    let mut cached_model: Option<String> = None;

    if let Ok(mut cache) = meta_cache().lock() {
        let next_seq = cache.seq.wrapping_add(1);
        if let Some(entry) = cache.entries.get_mut(&key) {
            if entry.sig == sig {
                entry.access = next_seq;
                let meta = entry.meta.clone();
                cache.seq = next_seq;
                return Some(meta);
            }
            #[cfg(unix)]
            let same_file = entry.sig.ino == sig.ino && sig.len >= entry.sig.len;
            #[cfg(not(unix))]
            let same_file = sig.len >= entry.sig.len;
            if same_file {
                if entry.head_resolved {
                    cached_head = Some((entry.meta.first_created_at_ms, entry.meta.prompt.clone()));
                }
                cached_model = entry.meta.model.clone();
            }
        }
    }

    let (first_created_at_ms, prompt, head_resolved) = match cached_head {
        Some((ts, prompt)) => (ts, prompt, true),
        None => read_head_meta(path, parent_id),
    };

    const TAIL_WINDOWS: [u64; 3] = [MAX_STATUS_TRANSCRIPT_BYTES, 256 * 1024, MAX_TRANSCRIPT_BYTES];
    let mut records = Vec::new();
    let mut model: Option<String> = None;
    let mut tail_status: Option<&'static str> = None;
    let mut tail_awaiting_response = false;
    let mut latest_activity: Option<String> = None;
    let mut last_created_at_ms: Option<u64> = None;

    for (idx, &window) in TAIL_WINDOWS.iter().enumerate() {
        records = read_tail_lines(path, window);
        let analyzed = analyze_tail_records(&records, parent_id);
        model = analyzed.0;
        tail_status = analyzed.1;
        tail_awaiting_response = analyzed.2;
        latest_activity = analyzed.3;
        last_created_at_ms = analyzed.4;
        let has_model = model.is_some() || cached_model.is_some();
        let sufficient = !records.is_empty()
            && tail_status.is_some()
            && has_model
            && (latest_activity.is_some() || tail_status == Some("completed"));
        if sufficient || sig.len <= window || idx + 1 == TAIL_WINDOWS.len() {
            break;
        }
    }
    if model.is_none() {
        model = cached_model;
    }
    if tail_status == Some("running") && latest_planner_wait_in_records(&records, parent_id) {
        tail_status = Some("waiting");
    }
    let updated_at_ms = sig_modified_ms(sig).or(last_created_at_ms);

    let meta = TranscriptMeta {
        first_created_at_ms,
        prompt,
        model,
        tail_status,
        tail_awaiting_response,
        latest_activity,
        updated_at_ms,
    };

    if let Ok(mut cache) = meta_cache().lock() {
        if cache.entries.len() >= MAX_META_CACHE_ENTRIES && !cache.entries.contains_key(&key) {
            if let Some(evict) = cache
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.access)
                .map(|(k, _)| k.clone())
            {
                cache.entries.remove(&evict);
            }
        }
        cache.seq = cache.seq.wrapping_add(1);
        let access = cache.seq;
        cache.entries.insert(
            key,
            CachedMetaEntry {
                sig,
                access,
                head_resolved,
                meta: meta.clone(),
            },
        );
    }

    Some(meta)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SummaryRunState {
    Running,
    Idle,
    Killed,
    Failed,
    Completed,
}

fn summary_db_path(root: &Path) -> Option<PathBuf> {
    let canon_root = fs::canonicalize(root).ok()?;
    if canon_root.file_name() != Some(OsStr::new("brain")) {
        return None;
    }
    let db_path = canon_root.parent()?.join("conversation_summaries.db");
    let meta = fs::symlink_metadata(&db_path).ok()?;
    meta.file_type().is_file().then_some(db_path)
}

fn companion_file_exists(db_path: &Path, suffix: &str) -> bool {
    let mut path = db_path.as_os_str().to_os_string();
    path.push(suffix);
    fs::symlink_metadata(Path::new(&path)).is_ok()
}

fn wal_has_data(db_path: &Path) -> bool {
    let mut wal_os = db_path.as_os_str().to_os_string();
    wal_os.push("-wal");
    match fs::symlink_metadata(Path::new(&wal_os)) {
        Ok(meta) => !meta.file_type().is_file() || meta.len() > 0,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => false,
        Err(_) => true,
    }
}

fn sqlite_immutable_uri(db_path: &Path) -> Option<String> {
    let raw = db_path.to_str()?;
    let mut encoded = String::with_capacity(raw.len() + 32);
    encoded.push_str("file:");
    for ch in raw.chars() {
        match ch {
            '%' => encoded.push_str("%25"),
            '?' => encoded.push_str("%3F"),
            '#' => encoded.push_str("%23"),
            _ => encoded.push(ch),
        }
    }
    encoded.push_str("?mode=ro&immutable=1");
    Some(encoded)
}

fn open_sqlite_readonly(path: &Path) -> rusqlite::Result<Connection> {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(path, flags)?;
    let _ = conn.busy_timeout(Duration::from_millis(500));
    let _ = conn.execute_batch("PRAGMA query_only = ON;");
    Ok(conn)
}

fn open_sqlite_readonly_immutable(path: &Path) -> Option<Connection> {
    let uri = sqlite_immutable_uri(path)?;
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY
        | OpenFlags::SQLITE_OPEN_NO_MUTEX
        | OpenFlags::SQLITE_OPEN_URI;
    let conn = Connection::open_with_flags(uri, flags).ok()?;
    let _ = conn.execute_batch("PRAGMA query_only = ON;");
    Some(conn)
}

fn query_summary_db<T>(
    db_path: &Path,
    query: impl Fn(&Connection) -> rusqlite::Result<T>,
) -> Option<T> {
    // When neither -shm nor a non-empty -wal is present, no WAL writer is active
    // and all committed pages live in the main DB file. Opening with immutable=1
    // first avoids creating a stray -shm file (or failing with SQLITE_CANTOPEN
    // when -shm cannot be created).
    if !companion_file_exists(db_path, "-shm") && !wal_has_data(db_path) {
        if let Some(result) =
            open_sqlite_readonly_immutable(db_path).and_then(|conn| query(&conn).ok())
        {
            return Some(result);
        }
    }
    if let Ok(conn) = open_sqlite_readonly(db_path) {
        if let Ok(result) = query(&conn) {
            return Some(result);
        }
    }
    if !companion_file_exists(db_path, "-shm") && !wal_has_data(db_path) {
        return open_sqlite_readonly_immutable(db_path).and_then(|conn| query(&conn).ok());
    }
    None
}

fn sqlite_bool(value: ValueRef<'_>) -> bool {
    match value {
        ValueRef::Integer(n) => n != 0,
        ValueRef::Real(f) => f != 0.0,
        ValueRef::Text(bytes) => {
            let text = String::from_utf8_lossy(bytes);
            matches!(text.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes")
        }
        _ => false,
    }
}

fn classify_summary_row(
    status: Option<&str>,
    not_fully_idle: bool,
    has_waiting_steps: bool,
    killed: bool,
) -> Option<SummaryRunState> {
    if killed {
        return Some(SummaryRunState::Killed);
    }
    let active_flags = not_fully_idle || has_waiting_steps;
    match status.and_then(status_value) {
        Some("interrupted") => Some(SummaryRunState::Killed),
        Some("failed") => Some(SummaryRunState::Failed),
        Some("completed") => Some(SummaryRunState::Completed),
        Some("running") => Some(SummaryRunState::Running),
        Some("waiting") => {
            if active_flags {
                Some(SummaryRunState::Running)
            } else {
                Some(SummaryRunState::Idle)
            }
        }
        _ => active_flags.then_some(SummaryRunState::Running),
    }
}

fn query_summary_states_chunk(
    conn: &Connection,
    chunk: &[String],
    out: &mut HashMap<String, SummaryRunState>,
) -> rusqlite::Result<()> {
    let placeholders = vec!["?"; chunk.len()].join(", ");
    // Older databases can have each optional flag independently.
    let columns = conn.prepare("SELECT * FROM conversation_summaries LIMIT 0")?;
    let flag = |name: &'static str| if columns.column_index(name).is_ok() { name } else { "0" };
    let sql = format!(
        "SELECT conversation_id, status, {}, {}, {} FROM conversation_summaries WHERE conversation_id IN ({placeholders})",
        flag("not_fully_idle"), flag("has_waiting_steps"), flag("killed")
    );
    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query(params_from_iter(chunk.iter()))?;
    while let Some(row) = rows.next()? {
        let Some(cid) = row.get::<_, Option<String>>(0)? else {
            continue;
        };
        let status = row.get::<_, Option<String>>(1)?;
        let not_fully_idle = sqlite_bool(row.get_ref(2)?);
        let has_waiting_steps = sqlite_bool(row.get_ref(3)?);
        let killed = sqlite_bool(row.get_ref(4)?);
        if let Some(state) =
            classify_summary_row(status.as_deref(), not_fully_idle, has_waiting_steps, killed)
        {
            out.insert(cid.to_ascii_lowercase(), state);
        }
    }
    Ok(())
}

fn read_summary_run_states<'a>(
    root: &Path,
    ids: impl IntoIterator<Item = &'a str>,
) -> HashMap<String, SummaryRunState> {
    let mut lookup = Vec::new();
    let mut seen = HashSet::new();
    for id in ids {
        if !is_uuid(id) {
            continue;
        }
        if seen.insert(id.to_owned()) {
            lookup.push(id.to_owned());
        }
        let lower = id.to_ascii_lowercase();
        if seen.insert(lower.clone()) {
            lookup.push(lower);
        }
    }
    if lookup.is_empty() {
        return HashMap::new();
    }
    let Some(db_path) = summary_db_path(root) else {
        return HashMap::new();
    };
    query_summary_db(&db_path, |conn| {
        let mut states = HashMap::new();
        for chunk in lookup.chunks(256) {
            query_summary_states_chunk(conn, chunk, &mut states)?;
        }
        Ok(states)
    })
    .unwrap_or_default()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SummaryActivity {
    /// Summary DB does not exist or has no row for this conversation.
    Absent,
    /// Summary DB exists but could not be read right now (e.g. concurrent SQLite lock).
    Busy,
    /// Row is still marked active (`RUNNING`, `WAITING`, `not_fully_idle`, or `has_waiting_steps`).
    Active,
    /// Row exists and is idle or terminal.
    Idle,
}

fn is_summary_row_active(
    status: Option<&str>,
    not_fully_idle: bool,
    has_waiting_steps: bool,
    killed: bool,
) -> bool {
    if not_fully_idle || has_waiting_steps {
        return true;
    }
    if killed {
        return false;
    }
    let Some(raw) = status.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    let lower = raw.to_ascii_lowercase();
    !(lower.contains("idle")
        || lower.contains("completed")
        || lower == "done"
        || lower.ends_with("_done")
        || lower.contains("failed")
        || lower.contains("error")
        || lower.contains("killed")
        || lower.contains("stopped")
        || lower.contains("cancelled")
        || lower.contains("canceled")
        || lower.contains("interrupted"))
}

pub(crate) fn conversation_summary_activity(app_data_dir: &Path, session_id: &str) -> SummaryActivity {
    let db_path = app_data_dir.join("conversation_summaries.db");
    let Ok(meta) = fs::symlink_metadata(&db_path) else {
        return SummaryActivity::Absent;
    };
    if !meta.file_type().is_file() {
        return SummaryActivity::Absent;
    }
    let lower = session_id.to_ascii_lowercase();
    match query_summary_db(&db_path, |conn| {
        let columns = conn.prepare("SELECT * FROM conversation_summaries LIMIT 0")?;
        let flag = |name: &'static str| if columns.column_index(name).is_ok() { name } else { "0" };
        let sql = format!(
            "SELECT status, {}, {}, {} FROM conversation_summaries WHERE conversation_id = ?1 OR conversation_id = ?2 LIMIT 1",
            flag("not_fully_idle"),
            flag("has_waiting_steps"),
            flag("killed"),
        );
        let mut stmt = conn.prepare(&sql)?;
        let mut rows = stmt.query([session_id, lower.as_str()])?;
        let Some(row) = rows.next()? else {
            return Ok(SummaryActivity::Absent);
        };
        let status = row.get::<_, Option<String>>(0)?;
        let not_fully_idle = sqlite_bool(row.get_ref(1)?);
        let has_waiting_steps = sqlite_bool(row.get_ref(2)?);
        let killed = sqlite_bool(row.get_ref(3)?);
        if is_summary_row_active(status.as_deref(), not_fully_idle, has_waiting_steps, killed) {
            Ok(SummaryActivity::Active)
        } else {
            Ok(SummaryActivity::Idle)
        }
    }) {
        Some(activity) => activity,
        None => SummaryActivity::Busy,
    }
}

fn resolve_effective_status(
    member: Option<&Value>,
    metadata: Option<&Value>,
    summary_state: Option<SummaryRunState>,
    parent_summary_state: Option<SummaryRunState>,
    tail_status: Option<&'static str>,
    tail_awaiting_response: bool,
) -> &'static str {
    let base = member_status(member, metadata);
    if matches!(base, "interrupted" | "failed" | "completed") {
        return base;
    }
    match summary_state {
        Some(SummaryRunState::Killed) => return "interrupted",
        Some(SummaryRunState::Failed) => return "failed",
        Some(SummaryRunState::Completed) => return "completed",
        Some(SummaryRunState::Running) => {
            if member.is_some() && tail_status == Some("waiting") {
                return "waiting";
            }
            return "running";
        }
        Some(SummaryRunState::Idle) => {
            return match tail_status {
                Some("completed") => {
                    if base == "waiting" { "waiting" } else { "completed" }
                }
                Some("failed") => "failed",
                Some("interrupted") => "interrupted",
                Some("waiting") => "waiting",
                Some("running") => {
                    if base == "waiting" {
                        "waiting"
                    } else if tail_awaiting_response
                        && parent_summary_state == Some(SummaryRunState::Running)
                    {
                        "running"
                    } else {
                        "interrupted"
                    }
                }
                None => {
                    if base == "waiting" {
                        "waiting"
                    } else if parent_summary_state == Some(SummaryRunState::Running) {
                        "running"
                    } else {
                        "interrupted"
                    }
                }
                _ => {
                    if base == "waiting" { "waiting" } else { "interrupted" }
                }
            };
        }
        None => {}
    }
    if member.is_some() {
        return match tail_status {
            Some("waiting") => "waiting",
            Some("failed") => "failed",
            Some("interrupted") => "interrupted",
            _ => base,
        };
    }
    tail_status.unwrap_or(base)
}

fn summary_for(
    root: &Path,
    parent: &str,
    id: &str,
    name: Option<&str>,
    member: Option<&Value>,
    metadata: Option<&Value>,
    summary_state: Option<SummaryRunState>,
    parent_summary_state: Option<SummaryRunState>,
) -> SubagentSummary {
    let metadata = metadata.unwrap_or(&Value::Null);
    let descriptor_role = descriptor_text(metadata, "typeName");
    let name = name
        .map(str::to_owned)
        .or_else(|| descriptor_name(metadata))
        .or_else(|| descriptor_role.map(str::to_owned))
        .unwrap_or_else(|| "子智能体".to_owned());
    let log = session_transcript(root, id);
    let meta = log
        .as_deref()
        .and_then(|path| read_transcript_meta(path, parent, member.is_some()));
    let tail_status = meta.as_ref().and_then(|m| m.tail_status);
    let tail_awaiting_response = meta.as_ref().is_some_and(|m| m.tail_awaiting_response);
    let status = resolve_effective_status(
        member,
        Some(metadata),
        summary_state,
        parent_summary_state,
        tail_status,
        tail_awaiting_response,
    );
    let model = member
        .and_then(|value| value.get("model"))
        .and_then(Value::as_str)
        .or_else(|| metadata.get("model").and_then(Value::as_str))
        .map(str::to_owned)
        .or_else(|| meta.as_ref().and_then(|m| m.model.clone()));
    let latest_activity = if status == "running" && tail_status == Some("failed") {
        Some("重试中…".to_owned())
    } else {
        meta.as_ref().and_then(|m| m.latest_activity.clone())
    };
    SubagentSummary {
        id: id.to_owned(),
        session_id: id.to_owned(),
        parent_subagent_id: None,
        tool_use_id: None,
        name,
        path: None,
        role: if member.is_some() {
            Some("worker".to_owned())
        } else {
            descriptor_role.map(str::to_owned)
        },
        model,
        effort: None,
        status: status.to_owned(),
        created_at_ms: meta.as_ref().and_then(|m| m.first_created_at_ms),
        updated_at_ms: meta.as_ref().and_then(|m| m.updated_at_ms),
        prompt: meta.as_ref().and_then(|m| m.prompt.clone()),
        latest_activity,
        inspectable: log.is_some(),
    }
}

struct Membership {
    members: BTreeMap<String, (String, Value)>,
    metadata: BTreeMap<String, Value>,
}

impl Membership {
    fn summary(
        &self,
        root: &Path,
        parent: &str,
        id: &str,
        summary_state: Option<SummaryRunState>,
        parent_summary_state: Option<SummaryRunState>,
    ) -> Option<SubagentSummary> {
        let member = self.members.get(id);
        let metadata = self.metadata.get(id);
        if member.is_none() && metadata.is_none() {
            return None;
        }
        Some(summary_for(
            root,
            parent,
            id,
            member.map(|(name, _)| name.as_str()),
            member.map(|(_, value)| value),
            metadata,
            summary_state,
            parent_summary_state,
        ))
    }

    fn ids(&self) -> impl Iterator<Item = &String> {
        self.members.keys().chain(self.metadata.keys())
    }
}

fn read_membership(root: &Path, parent: &str) -> Option<Membership> {
    let (_, parent_dir) = canonical_parent(root, parent)?;
    let generated = generated_dir(&parent_dir)?;
    let members_path = safe_path(&generated, "swarm/members.json");
    let members_json = members_path.as_deref().and_then(read_json);
    let mut members = BTreeMap::<String, (String, Value)>::new();
    let mut coordinators = HashSet::new();
    if let Some(entries) = members_json
        .as_ref()
        .and_then(|value| value.get("members"))
        .and_then(Value::as_object)
    {
        for (name, member) in entries {
            let Some(child) = member
                .get("conversation_id")
                .or_else(|| member.get("conversationId"))
                .and_then(Value::as_str)
                .filter(|id| is_uuid(id))
            else {
                continue;
            };
            let role = member
                .get("role")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if name.eq_ignore_ascii_case("coordinator")
                || role.eq_ignore_ascii_case("coordinator")
                || child == parent
            {
                coordinators.insert(child.to_owned());
                continue;
            }
            members.insert(child.to_owned(), (name.clone(), member.clone()));
        }
    }
    members.retain(|child, _| !coordinators.contains(child));

    let mut metadata = BTreeMap::<String, Value>::new();
    if let Some(directory) = safe_path(&generated, "subagents").filter(|path| path.is_dir()) {
        if let Ok(entries) = fs::read_dir(directory) {
            let mut paths: Vec<PathBuf> = entries
                .filter_map(Result::ok)
                .map(|entry| entry.path())
                .collect();
            paths.sort();
            for path in paths {
                if path.extension().and_then(|extension| extension.to_str()) != Some("json") {
                    continue;
                }
                let Some(child) = path
                    .file_stem()
                    .and_then(|stem| stem.to_str())
                    .filter(|id| is_uuid(id))
                else {
                    continue;
                };
                if child == parent || coordinators.contains(child) {
                    continue;
                }
                let Some(file_name) = path.file_name() else {
                    continue;
                };
                let Some(safe_file) = safe_path(&generated, Path::new("subagents").join(file_name))
                else {
                    continue;
                };
                if let Some(value) = read_json(&safe_file).filter(Value::is_object) {
                    metadata.insert(child.to_owned(), value);
                }
            }
        }
    }
    Some(Membership { members, metadata })
}

pub fn list(root: &Path, parent: &str) -> Vec<SubagentSummary> {
    let Some(membership) = read_membership(root, parent) else {
        return Vec::new();
    };
    let ids: std::collections::BTreeSet<_> = membership.ids().cloned().collect();
    let summary_states = read_summary_run_states(
        root,
        ids.iter().map(String::as_str).chain(std::iter::once(parent)),
    );
    let parent_state = summary_states.get(&parent.to_ascii_lowercase()).copied();
    ids.into_iter()
        .filter_map(|id| {
            let state = summary_states.get(&id.to_ascii_lowercase()).copied();
            membership.summary(root, parent, &id, state, parent_state)
        })
        .collect()
}

fn capped_string(value: &str, max_bytes: usize) -> String {
    if value.len() <= max_bytes {
        return value.to_owned();
    }
    let mut end = max_bytes;
    while !value.is_char_boundary(end) {
        end -= 1;
    }
    value[..end].to_owned()
}

fn named_strings(value: Option<&Value>) -> BTreeMap<String, String> {
    value
        .and_then(Value::as_object)
        .into_iter()
        .flat_map(|entries| entries.iter())
        .filter_map(|(key, value)| {
            value
                .as_str()
                .map(|text| (key.clone(), capped_string(text, 4096)))
        })
        .collect()
}

fn board_messages(path: Option<&Path>) -> Vec<Value> {
    let Some(path) = path else {
        return Vec::new();
    };
    let mut messages: Vec<Value> = read_tail_lines(path, MAX_BOARD_BYTES)
        .into_iter()
        .filter_map(|line| {
            let seq = line.get("seq")?.as_u64()?;
            let agent = line.get("agent")?.as_str()?;
            let time = line.get("time")?.as_str()?;
            let text = line.get("text")?.as_str()?;
            let mut message = json!({
                "seq": seq,
                "agent": capped_string(agent, 256),
                "time": capped_string(time, 128),
                "text": capped_string(text, MAX_TEXT_BYTES),
            });
            if let Some(kind) = line.get("kind").and_then(Value::as_str) {
                message["kind"] = json!(capped_string(kind, 128));
            }
            Some(message)
        })
        .collect();
    if messages.len() > 100 {
        messages.drain(..messages.len() - 100);
    }
    messages
}

pub fn board(root: &Path, parent: &str) -> Option<Value> {
    let (_, parent_dir) = canonical_parent(root, parent)?;
    let swarm = swarm_dir(&parent_dir)?;
    let plan = safe_path(&swarm, "plan.json").and_then(|path| read_json(&path));
    let messages_path = safe_path(&swarm, "board.jsonl").filter(|path| path.is_file());
    let messages = board_messages(messages_path.as_deref());
    let goal = plan
        .as_ref()
        .and_then(|value| value.get("goal"))
        .and_then(Value::as_object)
        .map(|goal| {
            let mut result = serde_json::Map::new();
            for key in ["title", "line"] {
                if let Some(value) = goal.get(key).and_then(Value::as_str) {
                    result.insert(key.to_owned(), json!(capped_string(value, 4096)));
                }
            }
            Value::Object(result)
        })
        .unwrap_or_else(|| json!({}));
    let tasks = named_strings(plan.as_ref().and_then(|value| value.get("tasks")));
    let threads = plan
        .as_ref()
        .and_then(|value| value.get("threads"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|thread| {
            let id = thread.get("id")?.as_str()?;
            let title = thread.get("title")?.as_str()?;
            let mut result = json!({
                "id": capped_string(id, 256),
                "title": capped_string(title, 4096),
                "tasks": thread.get("tasks").and_then(Value::as_array)
                    .into_iter().flatten().filter_map(Value::as_str)
                    .map(|task| capped_string(task, 4096)).collect::<Vec<_>>(),
            });
            if let Some(goal) = thread.get("goal").and_then(Value::as_str) {
                result["goal"] = json!(capped_string(goal, 4096));
            }
            Some(result)
        })
        .collect::<Vec<_>>();
    Some(json!({
        "goal": goal,
        "tasks": tasks,
        "threads": threads,
        "messages": messages,
    }))
}

fn is_internal_type(kind: &str) -> bool {
    let upper = kind.to_ascii_uppercase();
    upper.contains("THINK")
        || upper.contains("SYSTEM")
        || upper.contains("INTERNAL")
        || upper.contains("DEBUG")
}

fn record_text(record: &Value) -> Option<&str> {
    record.get("content").and_then(|content| {
        content
            .as_str()
            .or_else(|| content.get("text").and_then(Value::as_str))
    })
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(tag = "role", content = "text", rename_all = "lowercase")]
pub enum PreviewMessage {
    User(String),
    Assistant(String),
}

// Only the visible text is useful while ACP restores the authoritative thread.
// Never forward the surrounding workspace metadata, thoughts or tool payloads.
pub(crate) fn history_preview(root: &Path, session: &str) -> Vec<PreviewMessage> {
    let Some(path) = session_transcript(root, session) else {
        return Vec::new();
    };
    let records = read_tail_lines(&path, 512 * 1024);
    let mut messages = Vec::new();
    for record in records.iter().rev() {
        let Some((role, text)) = visible_transcript_text(record) else { continue; };
        let message = if role == "user" {
            PreviewMessage::User(capped_string(text, MAX_TEXT_BYTES))
        } else {
            PreviewMessage::Assistant(capped_string(text, MAX_TEXT_BYTES))
        };
        messages.push(message);
        if messages.len() == 6 {
            break;
        }
    }
    messages.reverse();
    messages
}

fn visible_transcript_text(record: &Value) -> Option<(&'static str, &str)> {
    let text = record_text(record)?.trim();
    if text.is_empty() { return None; }
    match record["type"].as_str() {
        Some("USER_INPUT") => text.strip_prefix("<USER_REQUEST>")
            .and_then(|text| text.split_once("</USER_REQUEST>"))
            .map(|(request, _)| request.trim())
            .filter(|text| !text.is_empty() && !text.contains("<ADDITIONAL_METADATA>"))
            .map(|text| ("user", text)),
        Some("PLANNER_RESPONSE") if !text.starts_with('<') && !text.contains("<ADDITIONAL_METADATA>")
            && !record["tool_calls"].as_array().is_some_and(|calls| !calls.is_empty()) => Some(("assistant", text)),
        _ => None,
    }
}

#[cfg(test)]
pub(crate) fn search_history(root: &Path, session: &str, matcher: &mut crate::router::search::Matcher) -> bool {
    search_history_with_cancel(root, session, matcher, None)
}

pub(crate) fn search_history_with_cancel(
    root: &Path,
    session: &str,
    matcher: &mut crate::router::search::Matcher,
    cancelled: Option<&tokio::sync::watch::Receiver<bool>>,
) -> bool {
    if cancelled.is_some_and(|flag| *flag.borrow()) {
        return false;
    }
    let Some((_, directory)) = canonical_child(root, session) else { return false; };
    // The compact transcript may omit content. Prefer the complete local log,
    // with the same canonical path checks used by history previews.
    let path = safe_path(&directory, ".system_generated/logs/transcript_full.jsonl")
        .filter(|path| path.is_file())
        .or_else(|| session_transcript(root, session));
    let Some(file) = path.and_then(|path| File::open(path).ok()) else { return false; };
    let mut reader = BufReader::new(file);
    let mut line = Vec::new();
    let mut covered = true;
    let mut line_count: usize = 0;
    loop {
        if line_count % 64 == 0 && cancelled.is_some_and(|flag| *flag.borrow()) {
            return false;
        }
        line_count += 1;
        line.clear();
        const MAX_SEARCH_LINE: u64 = 8 * 1024 * 1024;
        let size = Read::take(&mut reader, MAX_SEARCH_LINE + 1).read_until(b'\n', &mut line);
        match size {
            Ok(0) => break,
            Ok(size) if size as u64 > MAX_SEARCH_LINE => {
                covered = false;
                if line.last() != Some(&b'\n') {
                    loop {
                        let Ok(buffer) = reader.fill_buf() else { return false; };
                        if buffer.is_empty() { return false; }
                        let end = buffer.iter().position(|byte| *byte == b'\n');
                        let count = end.map_or(buffer.len(), |index| index + 1);
                        reader.consume(count);
                        if end.is_some() { break; }
                    }
                }
                continue;
            }
            Ok(_) => {}
            Err(_) => return false,
        }
        if !line.ends_with(b"\n") { covered = false; break; }
        let Ok(record) = serde_json::from_slice::<Value>(&line) else { covered = false; continue; };
        if record["truncated_fields"].as_array().is_some_and(|fields| !fields.is_empty()) {
            covered = false;
        }
        if let Some((role, text)) = visible_transcript_text(&record) {
            matcher.add(role, text, None, None, None);
        }
    }
    covered
}

fn push_update(updates: &mut VecDeque<Value>, update: Value) {
    if updates.len() == MAX_UPDATES {
        updates.pop_front();
    }
    updates.push_back(update);
}

fn sanitize_arg_value(value: &Value, depth: usize) -> Value {
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) => value.clone(),
        Value::String(text) => Value::String(capped_string(text, MAX_ARG_BYTES)),
        Value::Array(items) => {
            if depth >= 3 {
                return Value::Array(Vec::new());
            }
            Value::Array(
                items
                    .iter()
                    .take(24)
                    .map(|item| sanitize_arg_value(item, depth + 1))
                    .collect(),
            )
        }
        Value::Object(entries) => {
            if depth >= 3 {
                return Value::Object(Map::new());
            }
            let mut out = Map::new();
            for (k, v) in entries.iter().take(32) {
                out.insert(capped_string(k, 128), sanitize_arg_value(v, depth + 1));
            }
            Value::Object(out)
        }
    }
}

fn tool_call_kind(name: &str) -> Option<&'static str> {
    match name {
        "read_file" => Some("read"),
        "edit_file" | "write_file" => Some("edit"),
        "run_command" => Some("execute"),
        "grep_search" | "find_by_name" | "search_web" => Some("search"),
        "read_url_content" | "web_fetch" => Some("fetch"),
        _ => None,
    }
}

fn build_tool_call_update(step: u64, index: usize, call: &Value) -> Option<(String, Value)> {
    let raw_name = call.get("name").and_then(Value::as_str)?.trim();
    if raw_name.is_empty() {
        return None;
    }
    let name = capped_string(raw_name, 128);
    let id = format!("swarm-{step}-{index}");
    let args = call.get("args").and_then(Value::as_object);
    let kind = tool_call_kind(raw_name);

    let str_arg = |keys: &[&str]| -> Option<&str> {
        let map = args?;
        keys.iter()
            .find_map(|key| map.get(*key).and_then(Value::as_str))
            .map(str::trim)
            .filter(|value| !value.is_empty())
    };

    let mut obj = Map::new();
    obj.insert("sessionUpdate".to_owned(), json!("tool_call"));
    obj.insert("toolCallId".to_owned(), json!(id.clone()));
    obj.insert("name".to_owned(), json!(name.clone()));

    let title = match raw_name {
        "read_file" | "edit_file" | "write_file" => str_arg(&["Path", "path"])
            .map(|p| capped_string(path_leaf(p), 256))
            .unwrap_or_else(|| name.clone()),
        "run_command" => str_arg(&["toolSummary", "CommandLine", "command"])
            .and_then(|s| compact_line(s, 256))
            .unwrap_or_else(|| name.clone()),
        "grep_search" | "find_by_name" | "search_web" => str_arg(&["Query", "query", "Pattern", "pattern"])
            .and_then(|s| compact_line(s, 256))
            .unwrap_or_else(|| name.clone()),
        _ => name.clone(),
    };
    obj.insert("title".to_owned(), json!(title));
    obj.insert("status".to_owned(), json!("in_progress"));

    if let Some(kind) = kind {
        obj.insert("kind".to_owned(), json!(kind));
    }

    if let Some(args_map) = args {
        let sanitized = sanitize_arg_value(&Value::Object(args_map.clone()), 0);
        if matches!(raw_name, "read_file" | "edit_file" | "write_file") {
            if let Some(path) = str_arg(&["Path", "path"]) {
                let capped_path = capped_string(path, 1024);
                obj.insert("locations".to_owned(), json!([{ "path": capped_path }]));
                if raw_name == "edit_file" {
                    let mut diffs = Vec::new();
                    if let Some(edits) = args_map.get("Edits").and_then(Value::as_array) {
                        for edit in edits.iter().take(12) {
                            let old_text = edit.get("Target").and_then(Value::as_str).unwrap_or_default();
                            let new_text = edit.get("Replacement").and_then(Value::as_str).unwrap_or_default();
                            if !old_text.is_empty() || !new_text.is_empty() {
                                diffs.push(json!({
                                    "type": "diff",
                                    "path": capped_path,
                                    "oldText": capped_string(old_text, MAX_ARG_BYTES),
                                    "newText": capped_string(new_text, MAX_ARG_BYTES),
                                }));
                            }
                        }
                    } else {
                        let old_text = args_map.get("Target").and_then(Value::as_str).unwrap_or_default();
                        let new_text = args_map.get("Replacement").and_then(Value::as_str).unwrap_or_default();
                        if !old_text.is_empty() || !new_text.is_empty() {
                            diffs.push(json!({
                                "type": "diff",
                                "path": capped_path,
                                "oldText": capped_string(old_text, MAX_ARG_BYTES),
                                "newText": capped_string(new_text, MAX_ARG_BYTES),
                            }));
                        }
                    }
                    if !diffs.is_empty() {
                        obj.insert("content".to_owned(), Value::Array(diffs));
                    }
                }
            }
        }
        obj.insert("rawInput".to_owned(), sanitized);
    }

    Some((id, Value::Object(obj)))
}

#[derive(Default, Clone)]
struct TranscriptParserState {
    updates: VecDeque<Value>,
    pending: VecDeque<String>,
    model: Option<String>,
    first_created_at_ms: Option<u64>,
    last_created_at_ms: Option<u64>,
    active_started_at_ms: Option<u64>,
}

impl TranscriptParserState {
    fn ingest_record(&mut self, record: &Value, parent_id: &str) {
        if let Some(ts) = record_created_at_ms(record) {
            if self.first_created_at_ms.is_none() {
                self.first_created_at_ms = Some(ts);
            }
            self.last_created_at_ms = Some(ts);
        }
        let kind = record
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default();

        if let Some(parent_msg) = extract_parent_system_message(record, parent_id) {
            self.pending.clear();
            if let Some(ts) = record_created_at_ms(record) {
                self.active_started_at_ms = Some(ts);
            }
            push_update(
                &mut self.updates,
                json!({
                    "sessionUpdate": "user_message_chunk",
                    "inlineReply": false,
                    "content": { "type": "text", "text": capped_string(parent_msg, MAX_TEXT_BYTES) },
                }),
            );
            return;
        }

        if is_internal_type(kind) {
            return;
        }

        match kind {
            "USER_INPUT" => {
                self.pending.clear();
                if let Some(ts) = record_created_at_ms(record) {
                    self.active_started_at_ms = Some(ts);
                }
                if let Some(text) = record_text(record) {
                    push_update(
                        &mut self.updates,
                        json!({
                            "sessionUpdate": "user_message_chunk",
                            "inlineReply": false,
                            "content": { "type": "text", "text": capped_string(text, MAX_TEXT_BYTES) },
                        }),
                    );
                }
            }
            "PLANNER_RESPONSE" => {
                self.pending.clear();
                if let Some(model) = record
                    .get("model")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|m| !m.is_empty())
                {
                    self.model = Some(capped_string(model, 128));
                }
                if let Some(thinking) = record
                    .get("thinking")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|text| !text.is_empty())
                {
                    push_update(
                        &mut self.updates,
                        json!({
                            "sessionUpdate": "agent_thought_chunk",
                            "content": { "type": "text", "text": capped_string(thinking, MAX_TEXT_BYTES) },
                            "done": true,
                        }),
                    );
                }
                if let Some(text) = record_text(record).filter(|text| !text.is_empty()) {
                    push_update(
                        &mut self.updates,
                        json!({
                            "sessionUpdate": "agent_message_chunk",
                            "content": { "type": "text", "text": capped_string(text, MAX_TEXT_BYTES) },
                            "done": true,
                        }),
                    );
                }
                let Some(step) = record.get("step_index").and_then(Value::as_u64) else {
                    return;
                };
                if let Some(tool_calls) = record.get("tool_calls").and_then(Value::as_array) {
                    for (index, call) in tool_calls.iter().enumerate() {
                        if let Some((id, update)) = build_tool_call_update(step, index, call) {
                            push_update(&mut self.updates, update);
                            self.pending.push_back(id);
                        }
                    }
                }
            }
            "GENERIC" => {
                let Some(id) = self.pending.pop_front() else {
                    return;
                };
                let raw_status = record
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let status = if status_value(raw_status) == Some("failed") {
                    "failed"
                } else if status_value(raw_status) == Some("interrupted") {
                    "cancelled"
                } else {
                    "completed"
                };
                let output = record_text(record).unwrap_or_default();
                push_update(
                    &mut self.updates,
                    json!({
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": id,
                        "status": status,
                        "rawOutput": capped_string(output, MAX_TEXT_BYTES),
                    }),
                );
            }
            "ERROR_MESSAGE" => {
                self.pending.clear();
                if let Some(text) = record_error_text(record).filter(|text| !text.trim().is_empty()) {
                    push_update(
                        &mut self.updates,
                        json!({
                            "sessionUpdate": "agent_message_chunk",
                            "content": { "type": "text", "text": capped_string(text, MAX_TEXT_BYTES) },
                            "done": true,
                        }),
                    );
                }
            }
            _ => {}
        }
    }
}

struct CachedLoadEntry {
    sig: FileSig,
    parsed_offset: u64,
    full_file: bool,
    access: u64,
    state: TranscriptParserState,
}

#[derive(Default)]
struct LoadCache {
    seq: u64,
    entries: HashMap<(PathBuf, String), CachedLoadEntry>,
}

fn load_cache() -> &'static Mutex<LoadCache> {
    static CACHE: OnceLock<Mutex<LoadCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(LoadCache::default()))
}

fn read_lines_from_offset(
    path: &Path,
    start: u64,
    limit: u64,
    max_len: u64,
) -> Option<(Vec<Value>, u64)> {
    let mut file = File::open(path).ok()?;
    let live_len = file.metadata().ok()?.len();
    if live_len < start {
        return None;
    }
    let effective_len = live_len.min(max_len);
    if start >= effective_len {
        return Some((Vec::new(), start));
    }
    let to_read = (effective_len - start).min(limit);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut bytes = Vec::new();
    file.take(to_read).read_to_end(&mut bytes).ok()?;
    let Some(last_newline) = bytes.iter().rposition(|byte| *byte == b'\n') else {
        return Some((Vec::new(), start));
    };
    let consumed = last_newline + 1;
    bytes.truncate(consumed);
    let records = String::from_utf8_lossy(&bytes)
        .lines()
        .filter_map(|line| serde_json::from_str(line).ok())
        .filter(Value::is_object)
        .collect();
    Some((records, start + consumed as u64))
}

fn load_parsed_transcript(path: &Path, parent_id: &str, sig: FileSig) -> TranscriptParserState {
    let key = (path.to_path_buf(), parent_id.to_owned());

    // Fast path: exact cache hit or incremental append on the same file.
    let incremental_base = if let Ok(mut cache) = load_cache().lock() {
        let next_seq = cache.seq.wrapping_add(1);
        if let Some(entry) = cache.entries.get_mut(&key) {
            if entry.sig == sig {
                entry.access = next_seq;
                let state = entry.state.clone();
                cache.seq = next_seq;
                return state;
            }
            #[cfg(unix)]
            let same_inode = entry.sig.ino == sig.ino;
            #[cfg(not(unix))]
            let same_inode = true;
            if same_inode
                && entry.full_file
                && sig.len >= entry.parsed_offset
                && sig.len <= MAX_TRANSCRIPT_BYTES
            {
                Some((entry.parsed_offset, entry.state.clone()))
            } else {
                None
            }
        } else {
            None
        }
    } else {
        None
    };

    let (state, parsed_offset, full_file) = if let Some((offset, mut state)) = incremental_base {
        if let Some((delta_records, next_offset)) =
            read_lines_from_offset(path, offset, MAX_TRANSCRIPT_BYTES.saturating_sub(offset), sig.len)
        {
            for record in &delta_records {
                state.ingest_record(record, parent_id);
            }
            (state, next_offset, true)
        } else {
            parse_full_transcript(path, parent_id, sig.len)
        }
    } else {
        parse_full_transcript(path, parent_id, sig.len)
    };

    if let Ok(mut cache) = load_cache().lock() {
        if cache.entries.len() >= MAX_LOAD_CACHE_ENTRIES && !cache.entries.contains_key(&key) {
            if let Some(evict) = cache
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.access)
                .map(|(k, _)| k.clone())
            {
                cache.entries.remove(&evict);
            }
        }
        cache.seq = cache.seq.wrapping_add(1);
        let access = cache.seq;
        cache.entries.insert(
            key,
            CachedLoadEntry {
                sig,
                parsed_offset,
                full_file,
                access,
                state: state.clone(),
            },
        );
    }

    state
}

fn parse_full_transcript(path: &Path, parent_id: &str, length: u64) -> (TranscriptParserState, u64, bool) {
    let mut state = TranscriptParserState::default();
    if length <= MAX_TRANSCRIPT_BYTES {
        if let Some((records, parsed_offset)) = read_lines_from_offset(path, 0, MAX_TRANSCRIPT_BYTES, length) {
            for record in &records {
                state.ingest_record(record, parent_id);
            }
            return (state, parsed_offset, true);
        }
    }
    let records = read_tail_lines(path, MAX_TRANSCRIPT_BYTES);
    for record in &records {
        state.ingest_record(record, parent_id);
    }
    (state, length, false)
}

pub fn load(root: &Path, parent: &str, child: &str) -> Option<LoadedSubagentSession> {
    load_with_revision(root, parent, child, None)
}

pub fn load_with_revision(
    root: &Path,
    parent: &str,
    child: &str,
    if_none_match: Option<&str>,
) -> Option<LoadedSubagentSession> {
    if !is_uuid(child) {
        return None;
    }
    let membership = read_membership(root, parent)?;
    let summary_states = read_summary_run_states(root, [parent, child]);
    let summary_state = summary_states.get(&child.to_ascii_lowercase()).copied();
    let parent_state = summary_states.get(&parent.to_ascii_lowercase()).copied();
    let summary = membership.summary(root, parent, child, summary_state, parent_state)?;
    let Some(log) = session_transcript(root, child) else {
        // Reject redirected/symlinked child directories or symlinked transcripts; only return an
        // empty pending session when the child directory or transcript simply does not exist yet.
        let canon_root = fs::canonicalize(root).ok()?;
        let raw_child = canon_root.join(child);
        if fs::symlink_metadata(&raw_child).is_ok() {
            let (_, child_dir) = canonical_child(root, child)?;
            let raw_log = child_dir.join(".system_generated/logs/transcript.jsonl");
            let raw_full = child_dir.join(".system_generated/logs/transcript_full.jsonl");
            if fs::symlink_metadata(&raw_log).is_ok() || fs::symlink_metadata(&raw_full).is_ok() {
                return None;
            }
        }
        let revision = format!(
            "empty:{}:{}:{}",
            summary.status,
            summary.name,
            summary.model.as_deref().unwrap_or(""),
        );
        let unchanged = (if_none_match == Some(revision.as_str())).then_some(true);
        return Some(LoadedSubagentSession {
            protocol: "acp".to_owned(),
            subagent_id: child.to_owned(),
            session_id: child.to_owned(),
            name: Some(summary.name),
            path: None,
            role: summary.role,
            model: summary.model,
            effort: None,
            status: Some(summary.status),
            duration_ms: None,
            active_started_at_ms: None,
            revision: Some(revision),
            unchanged,
            updates: Vec::new(),
            claude_lines: Vec::new(),
        });
    };
    let sig = file_sig(&log)?;
    #[cfg(unix)]
    let revision = format!(
        "{}:{}:{}:{}:{}:{}",
        sig.ino,
        sig.len,
        sig.modified_nanos,
        summary.status,
        summary.name,
        summary.model.as_deref().unwrap_or(""),
    );
    #[cfg(not(unix))]
    let revision = format!(
        "{}:{}:{}:{}:{}",
        sig.len,
        sig.modified_nanos,
        summary.status,
        summary.name,
        summary.model.as_deref().unwrap_or(""),
    );

    if if_none_match == Some(revision.as_str()) {
        return Some(LoadedSubagentSession {
            protocol: "acp".to_owned(),
            subagent_id: child.to_owned(),
            session_id: child.to_owned(),
            name: Some(summary.name),
            path: None,
            role: summary.role,
            model: summary.model,
            effort: None,
            status: Some(summary.status),
            duration_ms: None,
            active_started_at_ms: None,
            revision: Some(revision),
            unchanged: Some(true),
            updates: Vec::new(),
            claude_lines: Vec::new(),
        });
    }

    let parsed = load_parsed_transcript(&log, parent, sig);
    let model = summary.model.or(parsed.model);
    let first_ts = summary.created_at_ms.or(parsed.first_created_at_ms);
    let last_ts = parsed.last_created_at_ms.or(summary.updated_at_ms);
    let is_running = summary.status == "running";
    let duration_ms = if is_running {
        None
    } else {
        first_ts
            .zip(last_ts)
            .and_then(|(start, end)| (end >= start).then_some(end - start))
    };
    let active_started_at_ms = if is_running {
        parsed.active_started_at_ms.or(first_ts)
    } else {
        None
    };

    Some(LoadedSubagentSession {
        protocol: "acp".to_owned(),
        subagent_id: child.to_owned(),
        session_id: child.to_owned(),
        name: Some(summary.name),
        path: None,
        role: summary.role,
        model,
        effort: None,
        status: Some(summary.status),
        duration_ms,
        active_started_at_ms,
        revision: Some(revision),
        unchanged: None,
        updates: parsed.updates.into_iter().collect(),
        claude_lines: Vec::new(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_DIR: AtomicU64 = AtomicU64::new(0);

    const PARENT: &str = "11111111-1111-4111-8111-111111111111";
    const WORKER: &str = "22222222-2222-4222-8222-222222222222";
    const OTHER: &str = "33333333-3333-4333-8333-333333333333";
    const FAILED: &str = "44444444-4444-4444-8444-444444444444";

    struct Fixture {
        root: PathBuf,
        parent_dir: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let suffix = NEXT_DIR.fetch_add(1, Ordering::Relaxed);
            let root = std::env::temp_dir()
                .join(format!("helm-swarm-test-{}-{suffix}", std::process::id()));
            let parent_dir = root.join(PARENT);
            fs::create_dir_all(parent_dir.join(".system_generated/swarm")).unwrap();
            fs::create_dir_all(parent_dir.join(".system_generated/subagents")).unwrap();
            Self { root, parent_dir }
        }

        fn write_json(&self, relative: &str, value: Value) {
            let path = self.parent_dir.join(relative);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, serde_json::to_vec(&value).unwrap()).unwrap();
        }

        fn write_log(&self, child: &str, content: &str) {
            let path = self
                .root
                .join(child)
                .join(".system_generated/logs/transcript.jsonl");
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, content).unwrap();
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn retry_probe_only_reports_new_complete_api_errors_once() {
        let fixture = Fixture::new();
        let old = json!({"type":"ERROR_MESSAGE", "error":"API error (attempt 4): old"});
        let mut log = format!("{old}\n");
        fixture.write_log(PARENT, &log);
        assert!(RetryProbe::new(fixture.root.clone(), "../other".into()).is_none());
        let mut probe = RetryProbe::new(fixture.root.clone(), PARENT.into()).unwrap();
        assert_eq!(probe.poll(), None);
        log.push_str(&json!({"type":"USER_INPUT", "content":"API error (attempt 1): text"}).to_string());
        log.push('\n');
        log.push_str(&json!({"type":"ERROR_MESSAGE", "error":"API error (attempt 2): unexpected EOF, details"}).to_string());
        fixture.write_log(PARENT, &log);
        assert_eq!(probe.poll(), None);
        log.push('\n');
        fixture.write_log(PARENT, &log);
        assert_eq!(probe.poll(), Some(json!({"sessionUpdate":"api_retry","attempt":2,"error":"connection"})));
        assert_eq!(probe.poll(), None);
        log.push_str(&format!("{old}\n{}\n", json!({"type":"PLANNER_RESPONSE","status":"DONE"})));
        fixture.write_log(PARENT, &log);
        assert_eq!(probe.poll(), Some(json!({"sessionUpdate":"api_retry","attempt":4,"recovered":true})));
        log.push_str(&format!("{old}\n{}\n", json!({"type":"USER_INPUT","content":"follow-up"})));
        fixture.write_log(PARENT, &log);
        assert_eq!(probe.poll(), None);
    }

    #[test]
    fn local_history_search_reads_main_transcript_without_metadata_or_tools() {
        let fixture = Fixture::new();
        fixture.write_log(PARENT, concat!(
            r#"{"type":"USER_INPUT","content":"<USER_REQUEST>Find needle</USER_REQUEST><ADDITIONAL_METADATA>hidden"}"#, "\n",
            r#"{"type":"PLANNER_RESPONSE","content":"Tool needle","tool_calls":[{}]}"#, "\n",
            r#"{"type":"PLANNER_RESPONSE","content":"Answer needle"}"#, "\n",
            r#"{"type":"GENERIC","content":"Hidden needle"}"#, "\n",
        ));
        let mut matcher = crate::router::search::Matcher::new("needle", PARENT);
        assert!(search_history(&fixture.root, PARENT, &mut matcher));
        let hits = serde_json::to_value(matcher.finish()).unwrap();
        assert_eq!(hits.as_array().unwrap().len(), 2);
        assert!(hits.to_string().contains("Find needle"));
        assert!(!hits.to_string().contains("hidden"));
        assert!(!hits.to_string().contains("Tool needle"));
        let mut missing = crate::router::search::Matcher::new("needle", OTHER);
        assert!(!search_history(&fixture.root, OTHER, &mut missing));
        assert!(!search_history(&fixture.root, "../escape", &mut missing));
        fixture.write_log(PARENT, "invalid record\n");
        assert!(!search_history(&fixture.root, PARENT, &mut missing));
    }

    #[test]
    fn local_history_search_reports_partial_transcripts() {
        let fixture = Fixture::new();
        let text = "x".repeat(8 * 1024 * 1024 + 1)
            + "\n{\"type\":\"PLANNER_RESPONSE\",\"content\":\"Latest needle\"}\n";
        fixture.write_log(PARENT, &text);
        let mut matcher = crate::router::search::Matcher::new("needle", PARENT);
        assert!(!search_history(&fixture.root, PARENT, &mut matcher));
        assert_eq!(matcher.finish().len(), 1);
        fixture.write_log(PARENT, "{\"type\":\"PLANNER_RESPONSE\",\"content\":\"Uncommitted needle\"}");
        let mut matcher = crate::router::search::Matcher::new("needle", PARENT);
        assert!(!search_history(&fixture.root, PARENT, &mut matcher));
        assert!(matcher.finish().is_empty());
    }

    #[test]
    fn local_history_search_prefers_complete_log_and_reads_beyond_preview_tail() {
        let fixture = Fixture::new();
        fixture.write_log(PARENT, "{\"type\":\"PLANNER_RESPONSE\",\"content\":\"Compact answer\",\"truncated_fields\":[\"content\"]}\n");
        let complete = fixture.parent_dir.join(".system_generated/logs/transcript_full.jsonl");
        let mut text = "{\"type\":\"PLANNER_RESPONSE\",\"content\":\"Oldest needle\"}\n".to_owned();
        let filler = serde_json::to_string(&json!({"type":"GENERIC","content":"x".repeat(1024)})).unwrap() + "\n";
        text.push_str(&filler.repeat(2200));
        fs::write(&complete, text).unwrap();
        let mut matcher = crate::router::search::Matcher::new("needle", PARENT);
        assert!(search_history(&fixture.root, PARENT, &mut matcher));
        assert_eq!(matcher.finish().len(), 1);
        fs::remove_file(&complete).unwrap();
        let mut compact = crate::router::search::Matcher::new("Compact", PARENT);
        assert!(!search_history(&fixture.root, PARENT, &mut compact));
        assert_eq!(compact.finish().len(), 1);
    }

    #[test]
    fn history_preview_excludes_metadata_tool_payloads_and_incomplete_lines() {
        let fixture = Fixture::new();
        fixture.write_log(PARENT, concat!(
            r#"{"type":"USER_INPUT","content":"<USER_REQUEST>Question</USER_REQUEST><ADDITIONAL_METADATA>hidden"}"#, "\n",
            r#"{"type":"USER_INPUT","content":"<USER_REQUEST>incomplete"}"#, "\n",
            r#"{"type":"GENERIC","content":"tool result"}"#, "\n",
            r#"{"type":"PLANNER_RESPONSE","content":"tool","tool_calls":[{}]}"#, "\n",
            r#"{"type":"PLANNER_RESPONSE","content":{"text":"Answer"}}"#, "\n",
            r#"{"type":"PLANNER_RESPONSE","content":"not committed"}"#,
        ));
        assert_eq!(history_preview(&fixture.root, PARENT), vec![
            PreviewMessage::User("Question".into()), PreviewMessage::Assistant("Answer".into())
        ]);
        assert!(history_preview(&fixture.root, "../other").is_empty());
        assert!(history_preview(&fixture.root, OTHER).is_empty());
    }

    #[test]
    fn history_preview_is_bounded_and_rejects_cross_session_symlinks() {
        let fixture = Fixture::new();
        let lines: String = (0..20).map(|n| {
            format!("{}\n", json!({"type":"PLANNER_RESPONSE","content":n.to_string()}))
        }).collect();
        fixture.write_log(PARENT, &lines);
        let preview = history_preview(&fixture.root, PARENT);
        assert_eq!(preview.len(), 6);
        assert_eq!(preview[0], PreviewMessage::Assistant("14".into()));
        assert_eq!(preview[5], PreviewMessage::Assistant("19".into()));
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&fixture.parent_dir, fixture.root.join(OTHER)).unwrap();
            assert!(history_preview(&fixture.root, OTHER).is_empty());
        }
    }

    #[test]
    fn unions_members_and_child_metadata_but_excludes_coordinator() {
        let fixture = Fixture::new();
        fixture.write_json(
            ".system_generated/swarm/members.json",
            json!({
                "members": {
                    "coordinator": { "conversation_id": PARENT, "role": "coordinator" },
                    "tester": { "conversation_id": WORKER, "role": "worker", "phase": "RUNNING" },
                }
            }),
        );
        fixture.write_json(
            &format!(".system_generated/subagents/{OTHER}.json"),
            json!({
                "conversationId": OTHER,
                "subagentDescriptor": { "typeName": "worker", "role": "Swarm Worker (reviewer)" },
                "state": "SUBAGENT_STATE_ALIVE",
            }),
        );

        let listed = list(&fixture.root, PARENT);
        assert_eq!(
            listed
                .iter()
                .map(|summary| summary.id.as_str())
                .collect::<Vec<_>>(),
            [WORKER, OTHER]
        );
        assert_eq!(listed[0].name, "tester");
        assert_eq!(listed[0].role.as_deref(), Some("worker"));
        assert_eq!(listed[1].name, "reviewer");
        assert!(!listed.iter().any(|summary| summary.id == PARENT));
    }

    #[test]
    fn reports_waiting_from_swarm_wait_but_killed_is_terminal() {
        let fixture = Fixture::new();
        fixture.write_json(
            ".system_generated/swarm/members.json",
            json!({
                "members": {
                    "waiting": { "conversation_id": WORKER, "role": "worker", "phase": "RUNNING" },
                    "killed": { "conversation_id": OTHER, "role": "worker", "phase": "RUNNING", "killed": true },
                    "failed": { "conversation_id": FAILED, "role": "worker", "phase": "RUNNING", "status": "FAILED" },
                }
            }),
        );
        let planner = json!({
            "step_index": 124,
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "content": "Waiting for a reply",
            "tool_calls": [{ "name": "swarm_wait" }],
        });
        let completed = json!({
            "step_index": 125,
            "type": "GENERIC",
            "status": "DONE",
            "content": "wait result",
        });
        fixture.write_log(WORKER, &format!("{planner}\n{completed}\n"));
        fixture.write_log(OTHER, &format!("{planner}\n{completed}\n"));

        let listed = list(&fixture.root, PARENT);
        assert_eq!(listed[0].status, "waiting");
        assert_eq!(listed[1].status, "interrupted");
        assert_eq!(listed[2].status, "failed");
    }

    #[test]
    fn shapes_board_plan_and_recent_named_messages_only() {
        let fixture = Fixture::new();
        fixture.write_json(
            ".system_generated/swarm/plan.json",
            json!({
                "goal": { "title": "Ship safely", "line": "Validate the release path", "private": "ignore" },
                "tasks": { "tester": "Verify", "reviewer": "Inspect" },
                "threads": [{ "id": "thread-1", "title": "Quality", "goal": "Check behavior", "tasks": ["tester"], "private": true }],
                "private": "ignore",
            }),
        );
        let path = fixture
            .parent_dir
            .join(".system_generated/swarm/board.jsonl");
        fs::write(
            path,
            concat!(
                "{\"seq\":1,\"agent\":\"coordinator\",\"time\":\"now\",\"text\":\"@tester Verify\",\"kind\":\"brief\",\"private\":\"ignore\"}\n",
                "{\"seq\":2,\"agent\":\"tester\",\"time\":\"later\",\"text\":\"Done\",\"kind\":\"reply\"}\n",
                "{\"seq\":3,\"text\":\"partial\"}\n"
            ),
        )
        .unwrap();

        let shaped_board = board(&fixture.root, PARENT).unwrap();
        assert_eq!(
            shaped_board["goal"],
            json!({ "title": "Ship safely", "line": "Validate the release path" })
        );
        assert_eq!(shaped_board["tasks"]["tester"], "Verify");
        assert_eq!(shaped_board["threads"][0]["tasks"], json!(["tester"]));
        assert_eq!(shaped_board["messages"].as_array().unwrap().len(), 2);
        assert!(shaped_board["messages"][0].get("private").is_none());

        let recent = (1..=105)
            .map(|seq| {
                json!({
                    "seq": seq,
                    "agent": "coordinator",
                    "time": "now",
                    "text": seq.to_string(),
                })
                .to_string()
            })
            .collect::<Vec<_>>()
            .join("\n");
        fs::write(
            fixture
                .parent_dir
                .join(".system_generated/swarm/board.jsonl"),
            format!("{recent}\n"),
        )
        .unwrap();
        let recent = board(&fixture.root, PARENT).unwrap();
        assert_eq!(recent["messages"].as_array().unwrap().len(), 100);
        assert_eq!(recent["messages"][0]["seq"], 6);
    }

    #[test]
    fn rejects_invalid_parent_and_nonmember_before_reading_child_logs() {
        let fixture = Fixture::new();
        fixture.write_json(
            ".system_generated/swarm/members.json",
            json!({ "members": {} }),
        );
        fixture.write_log(OTHER, "{\"type\":\"USER_INPUT\",\"content\":\"private\"}\n");

        assert!(list(&fixture.root, "../escape").is_empty());
        assert!(is_swarm(&fixture.root, PARENT));
        assert!(list(&fixture.root, PARENT).is_empty());
        assert!(load(&fixture.root, PARENT, "../escape").is_none());
        assert!(load(&fixture.root, PARENT, OTHER).is_none());
        assert_eq!(
            board(&fixture.root, PARENT).unwrap(),
            json!({ "goal": {}, "tasks": {}, "threads": [], "messages": [] })
        );
        assert!(board(&fixture.root, "../escape").is_none());
    }

    #[test]
    fn returns_an_empty_board_when_members_exist_without_plan_or_messages() {
        let fixture = Fixture::new();
        fixture.write_json(
            ".system_generated/swarm/members.json",
            json!({
                "members": {
                    "tester": { "conversation_id": WORKER, "role": "worker", "phase": "RUNNING" }
                }
            }),
        );

        let board = board(&fixture.root, PARENT).unwrap();
        assert_eq!(board["tasks"], json!({}));
        assert_eq!(board["messages"], json!([]));
    }

    #[test]
    fn pairs_tool_results_fifo_and_omits_system_thinking_and_partial_tail() {
        let fixture = Fixture::new();
        fixture.write_json(
            ".system_generated/swarm/members.json",
            json!({
                "members": {
                    "tester": { "conversation_id": WORKER, "role": "worker", "phase": "RUNNING" }
                }
            }),
        );
        let content = [
            json!({ "step_index": 123, "type": "USER_INPUT", "content": "Check the change" }),
            json!({ "step_index": 124, "type": "PLANNER_RESPONSE", "status": "DONE", "content": "Reviewing.", "tool_calls": [{ "name": "post_message" }, { "name": "swarm_wait" }] }),
            json!({ "step_index": 125, "type": "GENERIC", "status": "DONE", "content": "first output" }),
            json!({ "step_index": 126, "type": "GENERIC", "status": "INTERRUPTED", "content": "second output" }),
            json!({ "step_index": 129, "type": "PLANNER_RESPONSE", "status": "DONE", "content": "Checking files", "tool_calls": [{ "name": "read_file" }] }),
            json!({ "step_index": 130, "type": "GENERIC", "status": "DONE", "content": "third output" }),
            json!({ "step_index": 131, "type": "PLANNER_RESPONSE", "status": "DONE", "content": "Old plan", "tool_calls": [{ "name": "stale_call" }] }),
            json!({ "step_index": 132, "type": "PLANNER_RESPONSE", "status": "DONE", "content": "New plan", "tool_calls": [{ "name": "search" }] }),
            json!({ "step_index": 133, "type": "GENERIC", "status": "DONE", "content": "fourth output" }),
            json!({ "step_index": 134, "type": "PLANNER_RESPONSE", "status": "DONE", "content": "Awaiting a new request", "tool_calls": [{ "name": "discarded" }] }),
            json!({ "step_index": 135, "type": "USER_INPUT", "content": "Next request" }),
            json!({ "step_index": 136, "type": "GENERIC", "status": "DONE", "content": "unpaired output" }),
            json!({ "step_index": 137, "type": "THINKING", "content": "private reasoning" }),
            json!({ "step_index": 137, "type": "SYSTEM_MESSAGE", "content": "private system text" }),
        ]
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n")
            + "\n{\"type\":\"GENERIC\",\"content\":\"partial";
        fixture.write_log(WORKER, &content);
        let loaded = load(&fixture.root, PARENT, WORKER).unwrap();
        let tool_starts: Vec<_> = loaded
            .updates
            .iter()
            .filter(|update| update["sessionUpdate"] == "tool_call")
            .collect();
        let tool_results: Vec<_> = loaded
            .updates
            .iter()
            .filter(|update| update["sessionUpdate"] == "tool_call_update")
            .collect();
        assert_eq!(tool_starts.len(), 6);
        assert_eq!(tool_results.len(), 4);
        assert_eq!(tool_results[0]["toolCallId"], tool_starts[0]["toolCallId"]);
        assert_eq!(tool_results[0]["rawOutput"], "first output");
        assert_eq!(tool_results[1]["toolCallId"], tool_starts[1]["toolCallId"]);
        assert_eq!(tool_results[1]["rawOutput"], "second output");
        assert_eq!(tool_results[1]["status"], "cancelled");
        assert_eq!(tool_results[2]["toolCallId"], tool_starts[2]["toolCallId"]);
        assert_eq!(tool_results[2]["rawOutput"], "third output");
        assert_eq!(tool_results[3]["toolCallId"], tool_starts[4]["toolCallId"]);
        assert_eq!(tool_results[3]["rawOutput"], "fourth output");
        assert!(loaded.updates.iter().any(|update| {
            update["sessionUpdate"] == "user_message_chunk"
                && update["content"]["text"] == "Check the change"
        }));
        let serialized = serde_json::to_string(&loaded.updates).unwrap();
        assert!(!serialized.contains("private reasoning"));
        assert!(!serialized.contains("private system text"));
        assert!(!serialized.contains("partial"));
    }

    #[test]
    fn lists_and_loads_ordinary_metadata_children_without_a_swarm_directory() {
        let fixture = Fixture::new();
        fs::remove_dir_all(fixture.parent_dir.join(".system_generated/swarm")).unwrap();
        fixture.write_json(
            &format!(".system_generated/subagents/{WORKER}.json"),
            json!({
                "conversationId": WORKER,
                "subagentDescriptor": { "typeName": "worker", "role": "Swarm Worker (tester)" },
                "state": "SUBAGENT_STATE_ALIVE",
            }),
        );
        fixture.write_log(
            WORKER,
            "{\"type\":\"USER_INPUT\",\"content\":\"Inspect\"}\n",
        );

        let listed = list(&fixture.root, PARENT);
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, WORKER);
        let loaded = load(&fixture.root, PARENT, WORKER).unwrap();
        assert_eq!(loaded.name.as_deref(), Some("tester"));
        assert!(board(&fixture.root, PARENT).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn rejects_child_directories_redirected_to_another_uuid() {
        use std::os::unix::fs::symlink;

        let fixture = Fixture::new();
        fixture.write_json(
            ".system_generated/swarm/members.json",
            json!({
                "members": {
                    "tester": { "conversation_id": WORKER, "role": "worker", "phase": "RUNNING" }
                }
            }),
        );
        let other_dir = fixture.root.join(OTHER);
        fs::create_dir_all(other_dir.join(".system_generated/logs")).unwrap();
        fs::write(
            other_dir.join(".system_generated/logs/transcript.jsonl"),
            "{\"type\":\"USER_INPUT\",\"content\":\"private\"}\n",
        )
        .unwrap();
        symlink(&other_dir, fixture.root.join(WORKER)).unwrap();

        assert!(load(&fixture.root, PARENT, WORKER).is_none());

        let redirected_root = fixture.root.join("redirected");
        fs::create_dir_all(redirected_root.join(OTHER).join(".system_generated/swarm")).unwrap();
        symlink(redirected_root.join(OTHER), redirected_root.join(PARENT)).unwrap();
        assert!(!is_swarm(&redirected_root, PARENT));
    }

    #[test]
    fn keeps_newest_transcript_updates() {
        let mut updates = VecDeque::new();
        for value in 0..(MAX_UPDATES + 2) {
            push_update(&mut updates, json!({ "value": value }));
        }
        assert_eq!(updates.len(), MAX_UPDATES);
        assert_eq!(updates.front().unwrap()["value"], 2);
        assert_eq!(updates.back().unwrap()["value"], MAX_UPDATES + 1);
    }

    #[test]
    fn parses_rfc3339_timestamps() {
        assert_eq!(parse_rfc3339_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_rfc3339_ms("1970-01-01T08:00:01.25+08:00"), Some(1250));
        assert_eq!(parse_rfc3339_ms("2026-12-21T09:00:49.500Z"), parse_rfc3339_ms("2026-12-21T17:00:49.500+08:00"));
        assert_eq!(parse_rfc3339_ms("invalid"), None);
    }

    #[test]
    fn parses_non_swarm_subagent_role_thinking_tools_parent_message_and_completion() {
        let fixture = Fixture::new();
        fs::remove_dir_all(fixture.parent_dir.join(".system_generated/swarm")).unwrap();
        fixture.write_json(
            &format!(".system_generated/subagents/{WORKER}.json"),
            json!({
                "conversationId": WORKER,
                "subagentDescriptor": { "typeName": "self", "role": "Backend Engineer" },
                "state": "SUBAGENT_STATE_ALIVE",
            }),
        );
        let parent_task = format!(
            "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-21T09:00:00Z sender={PARENT} priority=MESSAGE_PRIORITY_HIGH content=Inspect the parser and fix edge cases.\n</SYSTEM_MESSAGE>"
        );
        let system_notice = "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-21T09:00:01Z sender=system priority=MESSAGE_PRIORITY_LOW content=Internal server notice\n</SYSTEM_MESSAGE>";
        let initial_lines = [
            json!({ "step_index": 0, "type": "SYSTEM_MESSAGE", "status": "DONE", "created_at": "2026-12-21T09:00:00Z", "content": parent_task }),
            json!({ "step_index": 1, "type": "SYSTEM_MESSAGE", "status": "DONE", "created_at": "2026-12-21T09:00:01Z", "content": system_notice }),
            json!({
                "step_index": 2,
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": "2026-12-21T09:00:05Z",
                "model": "gemini-4-neon-xhigh",
                "thinking": "Check the parser file first.",
                "tool_calls": [
                    { "name": "read_file", "args": { "Path": "/path/to/workspace/src/parser.rs" } },
                    { "name": "edit_file", "args": { "Path": "/path/to/workspace/src/parser.rs", "Target": "old", "Replacement": "new" } },
                    { "name": "run_command", "args": { "CommandLine": "cargo test", "toolSummary": "Run tests" } },
                ],
            }),
            json!({ "step_index": 3, "type": "GENERIC", "status": "DONE", "created_at": "2026-12-21T09:00:08Z", "content": "file contents" }),
            json!({ "step_index": 4, "type": "GENERIC", "status": "DONE", "created_at": "2026-12-21T09:00:10Z", "content": "edited" }),
        ]
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n")
            + "\n";
        fixture.write_log(WORKER, &initial_lines);

        let listed = list(&fixture.root, PARENT);
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].name, "Backend Engineer");
        assert_eq!(listed[0].model.as_deref(), Some("gemini-4-neon-xhigh"));
        assert_eq!(listed[0].status, "running");
        assert_eq!(listed[0].prompt.as_deref(), Some("Inspect the parser and fix edge cases."));
        assert_eq!(listed[0].latest_activity.as_deref(), Some("执行 Run tests"));
        assert_eq!(listed[0].created_at_ms, parse_rfc3339_ms("2026-12-21T09:00:00Z"));

        let loaded = load(&fixture.root, PARENT, WORKER).unwrap();
        assert_eq!(loaded.status.as_deref(), Some("running"));
        assert_eq!(loaded.active_started_at_ms, parse_rfc3339_ms("2026-12-21T09:00:00Z"));
        assert!(loaded.duration_ms.is_none());
        let serialized = serde_json::to_string(&loaded.updates).unwrap();
        assert!(serialized.contains("Inspect the parser and fix edge cases."));
        assert!(!serialized.contains("Internal server notice"));
        assert!(loaded.updates.iter().any(|u| {
            u["sessionUpdate"] == "agent_thought_chunk"
                && u["content"]["text"] == "Check the parser file first."
        }));
        assert!(loaded.updates.iter().any(|u| {
            u["sessionUpdate"] == "tool_call"
                && u["name"] == "read_file"
                && u["kind"] == "read"
                && u["locations"][0]["path"] == "/path/to/workspace/src/parser.rs"
        }));
        assert!(loaded.updates.iter().any(|u| {
            u["sessionUpdate"] == "tool_call"
                && u["name"] == "edit_file"
                && u["kind"] == "edit"
                && u["content"][0]["type"] == "diff"
                && u["content"][0]["oldText"] == "old"
                && u["content"][0]["newText"] == "new"
        }));

        // Append tool result and final response without tool_calls -> status becomes completed.
        let appended = [
            json!({ "step_index": 5, "type": "GENERIC", "status": "DONE", "created_at": "2026-12-21T09:00:15Z", "content": "ok" }),
            json!({ "step_index": 6, "type": "PLANNER_RESPONSE", "status": "DONE", "created_at": "2026-12-21T09:00:25Z", "model": "gemini-4-neon-xhigh", "content": "All edge cases fixed." }),
        ]
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n")
            + "\n";
        let path = fixture
            .root
            .join(WORKER)
            .join(".system_generated/logs/transcript.jsonl");
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        use std::io::Write;
        file.write_all(appended.as_bytes()).unwrap();
        file.flush().unwrap();

        let listed_after = list(&fixture.root, PARENT);
        assert_eq!(listed_after[0].status, "completed");
        assert_eq!(listed_after[0].latest_activity.as_deref(), Some("All edge cases fixed."));

        let loaded_after = load(&fixture.root, PARENT, WORKER).unwrap();
        assert_eq!(loaded_after.status.as_deref(), Some("completed"));
        assert_eq!(loaded_after.duration_ms, Some(25_000));
        assert!(loaded_after.updates.iter().any(|u| {
            u["sessionUpdate"] == "agent_message_chunk"
                && u["content"]["text"] == "All edge cases fixed."
        }));
    }

    #[test]
    fn supports_if_none_match_and_incremental_append_and_truncation_fallback() {
        let fixture = Fixture::new();
        fs::remove_dir_all(fixture.parent_dir.join(".system_generated/swarm")).unwrap();
        fixture.write_json(
            &format!(".system_generated/subagents/{WORKER}.json"),
            json!({
                "conversationId": WORKER,
                "subagentDescriptor": { "typeName": "research", "role": "Code Researcher" },
                "state": "SUBAGENT_STATE_ALIVE",
            }),
        );
        let first = json!({
            "step_index": 1,
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "content": "Step one",
            "tool_calls": [{ "name": "read_file", "args": { "Path": "/path/to/a.ts" } }],
        });
        fixture.write_log(WORKER, &format!("{first}\n"));

        let loaded = load_with_revision(&fixture.root, PARENT, WORKER, None).unwrap();
        let rev = loaded.revision.clone().expect("revision should be present");
        assert!(loaded.unchanged.is_none());
        assert_eq!(loaded.updates.len(), 2);

        // Matching revision skips parsing and returns unchanged with empty updates.
        let hit = load_with_revision(&fixture.root, PARENT, WORKER, Some(&rev)).unwrap();
        assert_eq!(hit.unchanged, Some(true));
        assert!(hit.updates.is_empty());
        assert_eq!(hit.revision.as_deref(), Some(rev.as_str()));

        // Partial line without trailing newline is ignored until completed.
        let path = fixture
            .root
            .join(WORKER)
            .join(".system_generated/logs/transcript.jsonl");
        {
            use std::io::Write;
            let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
            file.write_all(b"{\"step_index\":2,\"type\":\"GENERIC\",\"status\":\"DONE\",\"content\":\"ok\"}").unwrap();
        }
        let partial = load_with_revision(&fixture.root, PARENT, WORKER, Some(&rev)).unwrap();
        assert_eq!(partial.updates.len(), 2);
        {
            use std::io::Write;
            let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
            file.write_all(b"\n").unwrap();
        }
        let appended = load_with_revision(&fixture.root, PARENT, WORKER, Some(&rev)).unwrap();
        assert!(appended.unchanged.is_none());
        assert_eq!(appended.updates.len(), 3);
        assert_eq!(appended.updates[2]["sessionUpdate"], "tool_call_update");

        // Rewriting/truncating the file falls back to a full re-parse without stale entries.
        let replacement = json!({
            "step_index": 0,
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "content": "Fresh log",
        });
        fixture.write_log(WORKER, &format!("{replacement}\n"));
        let reloaded = load_with_revision(&fixture.root, PARENT, WORKER, None).unwrap();
        assert_eq!(reloaded.updates.len(), 1);
        assert_eq!(reloaded.updates[0]["content"]["text"], "Fresh log");
    }

    #[test]
    fn handles_large_tail_records_waking_messages_and_parenthetical_roles() {
        let fixture = Fixture::new();
        fs::remove_dir_all(fixture.parent_dir.join(".system_generated/swarm")).unwrap();
        fixture.write_json(
            &format!(".system_generated/subagents/{WORKER}.json"),
            json!({
                "conversationId": WORKER,
                "subagentDescriptor": { "typeName": "research", "role": "Backend Engineer (Rust)" },
                "state": "SUBAGENT_STATE_ALIVE",
            }),
        );

        // Before transcript exists, load_with_revision returns an empty session with revision.
        let pending = load_with_revision(&fixture.root, PARENT, WORKER, None).unwrap();
        assert!(pending.updates.is_empty());
        assert!(pending.revision.as_deref().unwrap().starts_with("empty:"));
        assert_eq!(pending.name.as_deref(), Some("Backend Engineer (Rust)"));

        // Empty 0-byte transcript must not poison meta_cache head fields once records are written.
        fixture.write_log(WORKER, "");
        let _ = list(&fixture.root, PARENT);

        let multi_block = format!(
            "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-24T07:00:00Z sender={PARENT} content=Inspect module\n</SYSTEM_MESSAGE>\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-24T07:00:00Z sender=system content=Internal notice\n</SYSTEM_MESSAGE>"
        );
        let head = json!({
            "step_index": 0,
            "type": "SYSTEM_MESSAGE",
            "status": "DONE",
            "created_at": "2026-12-24T07:00:00Z",
            "content": multi_block,
        });
        let big_reply = "A".repeat(48 * 1024);
        let tail = json!({
            "step_index": 1,
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "created_at": "2026-12-24T07:01:00Z",
            "model": "gemini-4-neon-xhigh",
            "content": big_reply,
        });
        fixture.write_log(WORKER, &format!("{head}\n{tail}\n"));

        let summaries = list(&fixture.root, PARENT);
        assert_eq!(summaries.len(), 1);
        assert_eq!(summaries[0].name, "Backend Engineer (Rust)");
        assert_eq!(summaries[0].status, "completed");
        assert_eq!(summaries[0].model.as_deref(), Some("gemini-4-neon-xhigh"));
        assert_eq!(summaries[0].prompt.as_deref(), Some("Inspect module"));
        assert!(summaries[0].created_at_ms.is_some());

        // A waking parent SYSTEM_MESSAGE after swarm_wait must transition back to running.
        let wait_call = json!({
            "step_index": 2,
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "model": "gemini-4-neon-xhigh",
            "tool_calls": [{ "name": "swarm_wait", "args": {} }],
        });
        let wake_msg = json!({
            "step_index": 3,
            "type": "SYSTEM_MESSAGE",
            "status": "DONE",
            "created_at": "2026-12-24T07:02:00Z",
            "content": format!("<SYSTEM_MESSAGE>\n[Message] sender={PARENT} content=Resume work\n</SYSTEM_MESSAGE>"),
        });
        fixture.write_log(WORKER, &format!("{head}\n{wait_call}\n{wake_msg}\n"));
        let woken = list(&fixture.root, PARENT);
        assert_eq!(woken[0].status, "running");
    }

    #[test]
    fn partial_summary_schemas_keep_each_available_flag() {
        for (flag, status, expected) in [
            ("not_fully_idle", "IDLE", SummaryRunState::Running),
            ("has_waiting_steps", "IDLE", SummaryRunState::Running),
            ("killed", "RUNNING", SummaryRunState::Killed),
        ] {
            let conn = Connection::open_in_memory().unwrap();
            conn.execute_batch(&format!(
                "CREATE TABLE conversation_summaries (conversation_id TEXT, status TEXT, {flag} INTEGER);
                 INSERT INTO conversation_summaries VALUES ('{WORKER}', '{status}', 1);"
            )).unwrap();
            let mut states = HashMap::new();
            query_summary_states_chunk(&conn, &[WORKER.to_owned()], &mut states).unwrap();
            assert_eq!(states.get(WORKER), Some(&expected));
        }
    }

    #[test]
    fn retrying_subagent_stays_running_when_summary_db_is_running_and_handles_wal() {
        let suffix = NEXT_DIR.fetch_add(1, Ordering::Relaxed);
        let base = std::env::temp_dir()
            .join(format!("helm-agy-retry-test-{}-{suffix}", std::process::id()));
        let brain = base.join("brain");
        let parent_dir = brain.join(PARENT);
        fs::create_dir_all(parent_dir.join(".system_generated/subagents")).unwrap();

        let write_meta = |child: &str, role: &str| {
            let path = parent_dir.join(format!(".system_generated/subagents/{child}.json"));
            fs::write(
                path,
                serde_json::to_vec(&json!({
                    "conversationId": child,
                    "subagentDescriptor": { "typeName": "self", "role": role },
                    "state": "SUBAGENT_STATE_ALIVE",
                }))
                .unwrap(),
            )
            .unwrap();
        };
        let write_log = |child: &str, lines: &[Value]| {
            let path = brain
                .join(child)
                .join(".system_generated/logs/transcript.jsonl");
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            let text = lines
                .iter()
                .map(Value::to_string)
                .collect::<Vec<_>>()
                .join("\n")
                + "\n";
            fs::write(path, text).unwrap();
        };

        write_meta(WORKER, "Backend Engineer");
        write_meta(OTHER, "Frontend Engineer");
        write_meta(FAILED, "Editor Engineer");

        write_log(
            WORKER,
            &[
                json!({
                    "step_index": 0,
                    "type": "SYSTEM_MESSAGE",
                    "status": "DONE",
                    "created_at": "2026-12-25T09:26:00Z",
                    "content": format!("<SYSTEM_MESSAGE>\n[Message] sender={PARENT} content=Implement feature\n</SYSTEM_MESSAGE>"),
                }),
                json!({
                    "step_index": 1,
                    "type": "PLANNER_RESPONSE",
                    "status": "DONE",
                    "created_at": "2026-12-25T09:26:10Z",
                    "model": "gemini-4-neon-xhigh",
                    "tool_calls": [{ "name": "read_file", "args": { "Path": "/path/to/workspace/a.rs" } }],
                }),
                json!({
                    "step_index": 2,
                    "type": "GENERIC",
                    "status": "DONE",
                    "created_at": "2026-12-25T09:26:12Z",
                    "content": "contents",
                }),
                json!({
                    "step_index": 3,
                    "type": "ERROR_MESSAGE",
                    "status": "DONE",
                    "created_at": "2026-12-25T09:29:10Z",
                    "error_code": 2,
                    "error": "API error (attempt 1): stream reading error: unexpected EOF",
                }),
            ],
        );
        write_log(
            OTHER,
            &[
                json!({
                    "step_index": 0,
                    "type": "PLANNER_RESPONSE",
                    "status": "ERROR",
                    "created_at": "2026-12-25T09:29:10Z",
                    "model": "gemini-4-neon-xhigh",
                    "thinking": "Planning implementation",
                    "error_code": 2,
                    "error": "stream reading error: unexpected EOF",
                }),
            ],
        );
        write_log(
            FAILED,
            &[
                json!({
                    "step_index": 0,
                    "type": "ERROR_MESSAGE",
                    "status": "DONE",
                    "created_at": "2026-12-25T09:29:10Z",
                    "error_code": 2,
                    "error": "API error (attempt 4): stream reading error: unexpected EOF",
                }),
            ],
        );

        let db_path = base.join("conversation_summaries.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "PRAGMA journal_mode = WAL;
                 CREATE TABLE conversation_summaries (
                     conversation_id TEXT PRIMARY KEY,
                     status TEXT NOT NULL DEFAULT '',
                     not_fully_idle NUMERIC NOT NULL DEFAULT 0,
                     killed NUMERIC NOT NULL DEFAULT 0
                 );",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1, 'CASCADE_RUN_STATUS_RUNNING', 1, 0)",
                [WORKER],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1, 'CASCADE_RUN_STATUS_RUNNING', 1, 0)",
                [OTHER],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1, 'CASCADE_RUN_STATUS_IDLE', 0, 0)",
                [FAILED],
            )
            .unwrap();

            // Open WAL writer (uncheckpointed changes in -wal): retrying subagents stay running.
            let listed = list(&brain, PARENT);
            let by_id: HashMap<&str, &SubagentSummary> =
                listed.iter().map(|s| (s.id.as_str(), s)).collect();
            assert_eq!(by_id[WORKER].status, "running");
            assert_eq!(by_id[WORKER].latest_activity.as_deref(), Some("重试中…"));
            assert_eq!(by_id[OTHER].status, "running");
            assert_eq!(by_id[OTHER].latest_activity.as_deref(), Some("重试中…"));
            assert_eq!(by_id[FAILED].status, "failed");
            assert_eq!(
                by_id[FAILED].latest_activity.as_deref(),
                Some("API error (attempt 4): stream reading error: unexpected EOF")
            );

            let loaded = load_with_revision(&brain, PARENT, WORKER, None).unwrap();
            assert_eq!(loaded.status.as_deref(), Some("running"));
            assert!(loaded.duration_ms.is_none());
            assert!(loaded.active_started_at_ms.is_some());
            let running_rev = loaded.revision.clone().unwrap();

            // Transition WORKER to idle (stopped retrying -> failed) and OTHER to killed -> interrupted.
            conn.execute(
                "UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE', not_fully_idle = 0 WHERE conversation_id = ?1",
                [WORKER],
            )
            .unwrap();
            conn.execute(
                "UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE', not_fully_idle = 0, killed = 1 WHERE conversation_id = ?1",
                [OTHER],
            )
            .unwrap();
            // Dropping conn checkpoints and removes -shm/-wal, leaving a WAL-mode DB with no -shm.
            drop(conn);

            let shm_path = base.join("conversation_summaries.db-shm");
            assert!(!shm_path.exists());

            // Must still read cleanly via immutable fallback without recreating -shm on disk.
            let after_close = list(&brain, PARENT);
            assert!(!shm_path.exists());
            let after_map: HashMap<&str, &SubagentSummary> =
                after_close.iter().map(|s| (s.id.as_str(), s)).collect();
            assert_eq!(after_map[WORKER].status, "failed");
            assert_eq!(
                after_map[WORKER].latest_activity.as_deref(),
                Some("API error (attempt 1): stream reading error: unexpected EOF")
            );
            assert_eq!(after_map[OTHER].status, "interrupted");

            // Revision invalidates when DB status transitions even though transcript.jsonl is unchanged.
            let reloaded = load_with_revision(&brain, PARENT, WORKER, Some(&running_rev)).unwrap();
            assert!(reloaded.unchanged.is_none());
            assert!(reloaded.updates.iter().any(|update| {
                update["content"]["text"] == "API error (attempt 1): stream reading error: unexpected EOF"
            }));
            assert_eq!(reloaded.status.as_deref(), Some("failed"));
            assert!(reloaded.duration_ms.is_some());
        }

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn summary_db_preserves_swarm_wait_supports_legacy_schema_uri_chars_and_rejects_symlinks() {
        let suffix = NEXT_DIR.fetch_add(1, Ordering::Relaxed);
        let base = std::env::temp_dir().join(format!(
            "helm-agy-uri #?test-{}-{suffix}",
            std::process::id()
        ));
        let brain = base.join("brain");
        let parent_dir = brain.join(PARENT);
        fs::create_dir_all(parent_dir.join(".system_generated/swarm")).unwrap();

        fs::write(
            parent_dir.join(".system_generated/swarm/members.json"),
            serde_json::to_vec(&json!({
                "members": {
                    "waiter": { "conversation_id": WORKER, "role": "worker", "phase": "RUNNING" },
                    "retrying": { "conversation_id": OTHER, "role": "worker", "phase": "RUNNING" },
                    "killed": { "conversation_id": FAILED, "role": "worker", "phase": "RUNNING", "killed": true },
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let write_log = |child: &str, lines: &[Value]| {
            let path = brain
                .join(child)
                .join(".system_generated/logs/transcript.jsonl");
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            let text = lines
                .iter()
                .map(Value::to_string)
                .collect::<Vec<_>>()
                .join("\n")
                + "\n";
            fs::write(path, text).unwrap();
        };
        write_log(
            WORKER,
            &[
                json!({ "step_index": 1, "type": "PLANNER_RESPONSE", "status": "DONE", "tool_calls": [{ "name": "swarm_wait" }] }),
                json!({ "step_index": 2, "type": "GENERIC", "status": "DONE", "content": "waiting" }),
            ],
        );
        write_log(
            OTHER,
            &[json!({ "step_index": 1, "type": "ERROR_MESSAGE", "status": "DONE", "error": "API error (attempt 1): EOF" })],
        );
        write_log(
            FAILED,
            &[json!({ "step_index": 1, "type": "ERROR_MESSAGE", "status": "DONE", "error": "API error (attempt 1): EOF" })],
        );

        // Legacy schema with only (conversation_id, status), closed WAL mode, and #/?/space in path.
        let db_path = base.join("conversation_summaries.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "PRAGMA journal_mode = WAL;
                 CREATE TABLE conversation_summaries (
                     conversation_id TEXT PRIMARY KEY,
                     status TEXT NOT NULL DEFAULT ''
                 );",
            )
            .unwrap();
            for cid in [WORKER, OTHER, FAILED] {
                conn.execute(
                    "INSERT INTO conversation_summaries VALUES (?1, 'CASCADE_RUN_STATUS_RUNNING')",
                    [cid],
                )
                .unwrap();
            }
        }

        let listed = list(&brain, PARENT);
        let by_id: HashMap<&str, &SubagentSummary> =
            listed.iter().map(|s| (s.id.as_str(), s)).collect();
        assert_eq!(by_id[WORKER].status, "waiting");
        assert_eq!(by_id[OTHER].status, "running");
        assert_eq!(by_id[OTHER].latest_activity.as_deref(), Some("重试中…"));
        assert_eq!(by_id[FAILED].status, "interrupted");

        // Symlinked summary DB is ignored, falling back safely to transcript status.
        #[cfg(unix)]
        {
            let target_db = base.join("elsewhere.db");
            fs::rename(&db_path, &target_db).unwrap();
            std::os::unix::fs::symlink(&target_db, &db_path).unwrap();
            let fallback = list(&brain, PARENT);
            let fallback_map: HashMap<&str, &SubagentSummary> =
                fallback.iter().map(|s| (s.id.as_str(), s)).collect();
            assert_eq!(fallback_map[OTHER].status, "failed");
        }

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn conversation_summary_activity_classifies_active_idle_absent_and_legacy_rows() {
        let suffix = NEXT_DIR.fetch_add(1, Ordering::Relaxed);
        let base = std::env::temp_dir().join(format!(
            "helm-agy-commit-summary-{}-{suffix}",
            std::process::id()
        ));
        fs::create_dir_all(&base).unwrap();

        assert_eq!(
            conversation_summary_activity(&base, WORKER),
            SummaryActivity::Absent
        );

        let db_path = base.join("conversation_summaries.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "PRAGMA journal_mode = WAL;
                 CREATE TABLE conversation_summaries (
                     conversation_id TEXT PRIMARY KEY,
                     status TEXT NOT NULL DEFAULT '',
                     not_fully_idle INTEGER NOT NULL DEFAULT 0,
                     has_waiting_steps INTEGER NOT NULL DEFAULT 0,
                     killed INTEGER NOT NULL DEFAULT 0
                 );",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES ('aaaa1111-1111-1111-1111-111111111111', 'CASCADE_RUN_STATUS_RUNNING', 1, 0, 0)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES ('bbbb2222-2222-2222-2222-222222222222', 'CASCADE_RUN_STATUS_IDLE', 1, 0, 0)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES ('cccc3333-3333-3333-3333-333333333333', 'CASCADE_RUN_STATUS_IDLE', 0, 1, 0)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES ('dddd4444-4444-4444-4444-444444444444', 'CASCADE_RUN_STATUS_IDLE', 0, 0, 0)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES ('eeee5555-5555-5555-5555-555555555555', '', 0, 0, 0)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES ('ffff6666-6666-6666-6666-666666666666', 'CASCADE_RUN_STATUS_RUNNING', 0, 0, 1)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES ('99997777-7777-7777-7777-777777777777', 'CASCADE_RUN_STATUS_WAITING_FOR_USER', 0, 0, 0)",
                [],
            )
            .unwrap();

            assert_eq!(
                conversation_summary_activity(&base, "aaaa1111-1111-1111-1111-111111111111"),
                SummaryActivity::Active
            );
            assert_eq!(
                conversation_summary_activity(&base, "bbbb2222-2222-2222-2222-222222222222"),
                SummaryActivity::Active
            );
            assert_eq!(
                conversation_summary_activity(&base, "cccc3333-3333-3333-3333-333333333333"),
                SummaryActivity::Active
            );
            assert_eq!(
                conversation_summary_activity(&base, "99997777-7777-7777-7777-777777777777"),
                SummaryActivity::Active
            );
            assert_eq!(
                conversation_summary_activity(&base, "dddd4444-4444-4444-4444-444444444444"),
                SummaryActivity::Idle
            );
            assert_eq!(
                conversation_summary_activity(&base, "eeee5555-5555-5555-5555-555555555555"),
                SummaryActivity::Idle
            );
            assert_eq!(
                conversation_summary_activity(&base, "ffff6666-6666-6666-6666-666666666666"),
                SummaryActivity::Idle
            );
            assert_eq!(
                conversation_summary_activity(&base, "00000000-0000-0000-0000-000000000000"),
                SummaryActivity::Absent
            );
        }

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn idle_summary_state_marks_mid_step_interrupted_and_respects_waiting_steps_swarm_wait_and_grace() {
        const PLANNER_TAIL: &str = "55555555-5555-4555-8555-555555555555";
        const WAITER: &str = "66666666-6666-4666-8666-666666666666";
        const DONE: &str = "77777777-7777-4777-8777-777777777777";
        const NO_LOG: &str = "88888888-8888-4888-8888-888888888888";
        const WAKING: &str = "99999999-9999-4999-8999-999999999999";

        let suffix = NEXT_DIR.fetch_add(1, Ordering::Relaxed);
        let base = std::env::temp_dir().join(format!(
            "helm-agy-idle-interrupt-test-{}-{suffix}",
            std::process::id()
        ));
        let brain = base.join("brain");
        let parent_dir = brain.join(PARENT);
        fs::create_dir_all(parent_dir.join(".system_generated/subagents")).unwrap();
        fs::create_dir_all(parent_dir.join(".system_generated/swarm")).unwrap();

        let write_meta = |child: &str, role: &str| {
            let path = parent_dir.join(format!(".system_generated/subagents/{child}.json"));
            fs::write(
                path,
                serde_json::to_vec(&json!({
                    "conversationId": child,
                    "subagentDescriptor": { "typeName": "self", "role": role },
                    "state": "SUBAGENT_STATE_ALIVE",
                }))
                .unwrap(),
            )
            .unwrap();
        };
        let write_log = |child: &str, lines: &[Value]| {
            let path = brain
                .join(child)
                .join(".system_generated/logs/transcript.jsonl");
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            let text = lines
                .iter()
                .map(Value::to_string)
                .collect::<Vec<_>>()
                .join("\n")
                + "\n";
            fs::write(path, text).unwrap();
        };

        for (cid, role) in [
            (WORKER, "Tool Researcher"),
            (PLANNER_TAIL, "Planner Researcher"),
            (OTHER, "Waiting Step Worker"),
            (DONE, "Completed Worker"),
            (NO_LOG, "Starting Worker"),
            (WAKING, "Waking Worker"),
        ] {
            write_meta(cid, role);
        }
        fs::write(
            parent_dir.join(".system_generated/swarm/members.json"),
            serde_json::to_vec(&json!({
                "members": {
                    "waiter": { "conversation_id": WAITER, "role": "worker", "phase": "RUNNING" }
                }
            }))
            .unwrap(),
        )
        .unwrap();

        // 1. Mid-step interrupted after GENERIC (DONE) + CHECKPOINT.
        write_log(
            WORKER,
            &[
                json!({
                    "step_index": 0,
                    "type": "SYSTEM_MESSAGE",
                    "status": "DONE",
                    "created_at": "2026-12-26T10:00:00Z",
                    "content": format!("<SYSTEM_MESSAGE>\n[Message] sender={PARENT} content=Audit module\n</SYSTEM_MESSAGE>"),
                }),
                json!({
                    "step_index": 1,
                    "type": "PLANNER_RESPONSE",
                    "status": "DONE",
                    "created_at": "2026-12-26T10:00:05Z",
                    "model": "gemini-4-neon-xhigh",
                    "tool_calls": [{ "name": "read_file", "args": { "Path": "/path/to/workspace/a.rs" } }],
                }),
                json!({
                    "step_index": 2,
                    "type": "GENERIC",
                    "status": "DONE",
                    "created_at": "2026-12-26T10:00:12Z",
                    "content": "file body",
                }),
                json!({
                    "step_index": 3,
                    "type": "CHECKPOINT",
                    "status": "DONE",
                    "created_at": "2026-12-26T10:00:18Z",
                    "content": "checkpoint",
                }),
            ],
        );

        // 2. Mid-step interrupted right on PLANNER_RESPONSE with tool_calls.
        write_log(
            PLANNER_TAIL,
            &[
                json!({
                    "step_index": 0,
                    "type": "USER_INPUT",
                    "created_at": "2026-12-26T10:00:00Z",
                    "content": "Check files",
                }),
                json!({
                    "step_index": 1,
                    "type": "PLANNER_RESPONSE",
                    "status": "DONE",
                    "created_at": "2026-12-26T10:00:10Z",
                    "model": "gemini-4-neon-xhigh",
                    "tool_calls": [{ "name": "read_file", "args": { "Path": "/path/to/workspace/b.rs" } }],
                }),
            ],
        );

        // 3. Subagent with has_waiting_steps = 1 while status = IDLE and not_fully_idle = 0.
        write_log(
            OTHER,
            &[
                json!({
                    "step_index": 0,
                    "type": "USER_INPUT",
                    "created_at": "2026-12-26T10:00:00Z",
                    "content": "Run checks",
                }),
                json!({
                    "step_index": 1,
                    "type": "PLANNER_RESPONSE",
                    "status": "DONE",
                    "created_at": "2026-12-26T10:00:05Z",
                    "tool_calls": [{ "name": "run_command", "args": { "CommandLine": "cargo test" } }],
                }),
                json!({
                    "step_index": 2,
                    "type": "GENERIC",
                    "status": "DONE",
                    "created_at": "2026-12-26T10:00:08Z",
                    "content": "ok",
                }),
            ],
        );

        // 4. Swarm worker parked on swarm_wait with CASCADE_RUN_STATUS_IDLE.
        write_log(
            WAITER,
            &[
                json!({
                    "step_index": 1,
                    "type": "PLANNER_RESPONSE",
                    "status": "DONE",
                    "created_at": "2026-12-26T10:00:05Z",
                    "tool_calls": [{ "name": "swarm_wait" }],
                }),
                json!({
                    "step_index": 2,
                    "type": "GENERIC",
                    "status": "DONE",
                    "created_at": "2026-12-26T10:00:06Z",
                    "content": "waiting",
                }),
            ],
        );

        // 5. Normal completed subagent with PLANNER_RESPONSE (DONE, no tool_calls).
        write_log(
            DONE,
            &[json!({
                "step_index": 1,
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": "2026-12-26T10:00:09Z",
                "content": "Finished cleanly.",
            })],
        );

        // 6. Waking child with only a parent SYSTEM_MESSAGE (NO_LOG intentionally has no transcript).
        write_log(
            WAKING,
            &[json!({
                "step_index": 0,
                "type": "SYSTEM_MESSAGE",
                "status": "DONE",
                "created_at": "2026-12-26T10:00:02Z",
                "content": format!("<SYSTEM_MESSAGE>\n[Message] sender={PARENT} content=Resume work\n</SYSTEM_MESSAGE>"),
            })],
        );

        let db_path = base.join("conversation_summaries.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "PRAGMA journal_mode = WAL;
                 CREATE TABLE conversation_summaries (
                     conversation_id TEXT PRIMARY KEY,
                     status TEXT NOT NULL DEFAULT '',
                     not_fully_idle INTEGER NOT NULL DEFAULT 0,
                     has_waiting_steps INTEGER NOT NULL DEFAULT 0,
                     killed INTEGER NOT NULL DEFAULT 0
                 );",
            )
            .unwrap();
            for (cid, status, not_fully_idle, has_waiting_steps, killed) in [
                (PARENT, "CASCADE_RUN_STATUS_RUNNING", 1, 0, 0),
                (WORKER, "CASCADE_RUN_STATUS_IDLE", 0, 0, 0),
                (PLANNER_TAIL, "CASCADE_RUN_STATUS_IDLE", 0, 0, 0),
                (OTHER, "CASCADE_RUN_STATUS_IDLE", 0, 1, 0),
                (WAITER, "CASCADE_RUN_STATUS_IDLE", 0, 0, 0),
                (DONE, "CASCADE_RUN_STATUS_IDLE", 0, 0, 0),
                (NO_LOG, "CASCADE_RUN_STATUS_IDLE", 0, 0, 0),
                (WAKING, "CASCADE_RUN_STATUS_IDLE", 0, 0, 0),
            ] {
                conn.execute(
                    "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5)",
                    rusqlite::params![cid, status, not_fully_idle, has_waiting_steps, killed],
                )
                .unwrap();
            }

            // While parent is RUNNING: mid-step IDLE children are interrupted,
            // has_waiting_steps keeps OTHER running, swarm_wait stays waiting,
            // DONE stays completed, and NO_LOG/WAKING get startup/wakeup grace.
            let listed = list(&brain, PARENT);
            let by_id: HashMap<&str, &SubagentSummary> =
                listed.iter().map(|s| (s.id.as_str(), s)).collect();
            assert_eq!(by_id[WORKER].status, "interrupted");
            assert_eq!(by_id[PLANNER_TAIL].status, "interrupted");
            assert_eq!(by_id[OTHER].status, "running");
            assert_eq!(by_id[WAITER].status, "waiting");
            assert_eq!(by_id[DONE].status, "completed");
            assert_eq!(by_id[NO_LOG].status, "running");
            assert_eq!(by_id[WAKING].status, "running");

            let worker_loaded = load_with_revision(&brain, PARENT, WORKER, None).unwrap();
            assert_eq!(worker_loaded.status.as_deref(), Some("interrupted"));
            assert_eq!(worker_loaded.duration_ms, Some(18_000));
            assert!(worker_loaded.active_started_at_ms.is_none());

            let planner_loaded = load_with_revision(&brain, PARENT, PLANNER_TAIL, None).unwrap();
            assert_eq!(planner_loaded.status.as_deref(), Some("interrupted"));
            assert_eq!(planner_loaded.duration_ms, Some(10_000));
            assert!(planner_loaded.active_started_at_ms.is_none());

            let no_log_running = load_with_revision(&brain, PARENT, NO_LOG, None).unwrap();
            assert_eq!(no_log_running.status.as_deref(), Some("running"));
            let no_log_rev = no_log_running.revision.clone().unwrap();

            let waking_running = load_with_revision(&brain, PARENT, WAKING, None).unwrap();
            assert_eq!(waking_running.status.as_deref(), Some("running"));
            let waking_rev = waking_running.revision.clone().unwrap();

            let other_running = load_with_revision(&brain, PARENT, OTHER, None).unwrap();
            assert_eq!(other_running.status.as_deref(), Some("running"));
            assert!(other_running.duration_ms.is_none());
            assert!(other_running.active_started_at_ms.is_some());
            let other_rev = other_running.revision.clone().unwrap();

            // Parent transitions to IDLE and OTHER clears has_waiting_steps without completing.
            conn.execute(
                "UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE', not_fully_idle = 0 WHERE conversation_id = ?1",
                [PARENT],
            )
            .unwrap();
            conn.execute(
                "UPDATE conversation_summaries SET has_waiting_steps = 0 WHERE conversation_id = ?1",
                [OTHER],
            )
            .unwrap();

            let after = list(&brain, PARENT);
            let after_map: HashMap<&str, &SubagentSummary> =
                after.iter().map(|s| (s.id.as_str(), s)).collect();
            assert_eq!(after_map[OTHER].status, "interrupted");
            assert_eq!(after_map[NO_LOG].status, "interrupted");
            assert_eq!(after_map[WAKING].status, "interrupted");
            assert_eq!(after_map[WAITER].status, "waiting");
            assert_eq!(after_map[DONE].status, "completed");

            let other_reloaded = load_with_revision(&brain, PARENT, OTHER, Some(&other_rev)).unwrap();
            assert!(other_reloaded.unchanged.is_none());
            assert_eq!(other_reloaded.status.as_deref(), Some("interrupted"));
            assert_eq!(other_reloaded.duration_ms, Some(8_000));
            assert!(other_reloaded.active_started_at_ms.is_none());

            let no_log_reloaded = load_with_revision(&brain, PARENT, NO_LOG, Some(&no_log_rev)).unwrap();
            assert!(no_log_reloaded.unchanged.is_none());
            assert_eq!(no_log_reloaded.status.as_deref(), Some("interrupted"));

            let waking_reloaded = load_with_revision(&brain, PARENT, WAKING, Some(&waking_rev)).unwrap();
            assert!(waking_reloaded.unchanged.is_none());
            assert_eq!(waking_reloaded.status.as_deref(), Some("interrupted"));
            assert_eq!(waking_reloaded.duration_ms, Some(0));
            assert!(waking_reloaded.active_started_at_ms.is_none());
        }

        let _ = fs::remove_dir_all(&base);
    }
}
