use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{json, Value};

use crate::protocol::{LoadedSubagentSession, SubagentSummary};

const HEAD_LINES: usize = 200;
const TAIL_BYTES: u64 = 256 * 1024;
const MAX_LOADED_LINES: usize = 3000;
const TITLE_CHARS: usize = 80;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub id: String,
    pub path: String,
    pub cwd: String,
    pub project_name: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub custom_title: Option<bool>,
    pub modified_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LoadedSession {
    pub session_id: String,
    pub cwd: String,
    pub truncated: bool,
    pub lines: Vec<Value>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RewoundSession {
    pub session_id: Option<String>,
    pub path: Option<String>,
}

pub fn list_sessions(projects_root: &Path) -> Vec<SessionSummary> {
    let Ok(projects) = fs::read_dir(projects_root) else {
        return Vec::new();
    };
    let mut sessions: Vec<SessionSummary> = projects
        .flatten()
        .filter(|project| project.path().is_dir())
        .flat_map(|project| fs::read_dir(project.path()).into_iter().flatten().flatten())
        .filter(|entry| entry.path().extension().is_some_and(|ext| ext == "jsonl") && entry.path().is_file())
        .filter_map(|entry| summarize(&entry.path()))
        .collect();
    sessions.sort_by(|a, b| b.modified_at_ms.cmp(&a.modified_at_ms));
    sessions
}

fn summarize(path: &Path) -> Option<SessionSummary> {
    let head = scan_head(path)?;
    let (custom_title, ai_title) = scan_tail(path);
    let cwd = head.cwd.unwrap_or_default();
    let project_name = Path::new(&cwd)
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .or_else(|| path.parent()?.file_name().map(|name| name.to_string_lossy().into_owned()))
        .unwrap_or_default();
    let has_custom_title = custom_title.is_some();
    let title = custom_title
        .or(ai_title)
        .unwrap_or_else(|| truncate_chars(&head.first_prompt, TITLE_CHARS));
    let modified_at_ms = fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0);
    Some(SessionSummary {
        id: path.file_stem()?.to_string_lossy().into_owned(),
        path: path.to_string_lossy().into_owned(),
        cwd,
        project_name,
        title,
        custom_title: has_custom_title.then_some(true),
        modified_at_ms,
    })
}

struct Head {
    cwd: Option<String>,
    first_prompt: String,
}

fn scan_head(path: &Path) -> Option<Head> {
    let reader = BufReader::new(File::open(path).ok()?);
    let mut head = Head { cwd: None, first_prompt: String::new() };
    for line in reader.lines().take(HEAD_LINES).map_while(Result::ok) {
        let Ok(record) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if head.cwd.is_none() {
            head.cwd = record.get("cwd").and_then(Value::as_str).map(String::from);
        }
        if head.first_prompt.is_empty() {
            if let Some(prompt) = real_user_prompt(&record) {
                head.first_prompt = prompt;
            }
        }
        if head.cwd.is_some() && !head.first_prompt.is_empty() {
            break;
        }
    }
    (!head.first_prompt.is_empty()).then_some(head)
}

const COMPACT_SUMMARY_PREFIX: &str =
    "This session is being continued from a previous conversation that ran out of context.";

fn is_task_notification(record: &Value) -> bool {
    match record.get("type").and_then(Value::as_str) {
        Some("user") => {
            record.pointer("/origin/kind").and_then(Value::as_str) == Some("task-notification")
        }
        Some("system") => record.get("subtype").and_then(Value::as_str) == Some("task_notification"),
        _ => false,
    }
}

fn is_compact_boundary(record: &Value) -> bool {
    record.get("type").and_then(Value::as_str) == Some("system")
        && matches!(
            record.get("subtype").and_then(Value::as_str),
            Some("compact_boundary" | "compact")
        )
}

fn is_hidden_transcript_record(record: &Value) -> bool {
    record.get("isMeta").and_then(Value::as_bool) == Some(true)
        || record.get("isCompactSummary").and_then(Value::as_bool) == Some(true)
        || record.get("isVisibleInTranscriptOnly").and_then(Value::as_bool) == Some(true)
}

fn real_user_prompt(record: &Value) -> Option<String> {
    if record.get("type").and_then(Value::as_str) != Some("user")
        || is_hidden_transcript_record(record)
        || record.get("isSidechain").and_then(Value::as_bool) == Some(true)
        || record.get("interruptedByCancel").and_then(Value::as_bool) == Some(true)
        || is_task_notification(record)
    {
        return None;
    }
    let content = record.get("message")?.get("content")?;
    let text = match content {
        Value::String(text) => text.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .enumerate()
            .filter(|(idx, block)| {
                block.get("type").and_then(Value::as_str) == Some("text")
                    && !crate::protocol::is_image_anchor_block_at(blocks, *idx)
            })
            .filter_map(|(_, block)| block.get("text").and_then(Value::as_str))
            .map(str::trim)
            .find(|t| {
                !t.is_empty()
                    && !t.starts_with('<')
                    && !is_hidden_prompt_prefix(t)
                    && !is_interrupted_marker(t)
            })?
            .to_string(),
        _ => return None,
    };
    let text = text.trim().to_string();
    (!text.is_empty()
        && !text.starts_with('<')
        && !is_hidden_prompt_prefix(&text)
        && !is_interrupted_marker(&text))
        .then_some(text)
}

fn scan_tail(path: &Path) -> (Option<String>, Option<String>) {
    let mut custom_title = None;
    let mut ai_title = None;
    let Ok(mut file) = File::open(path) else {
        return (custom_title, ai_title);
    };
    let Ok(len) = file.metadata().map(|meta| meta.len()) else {
        return (custom_title, ai_title);
    };
    let start = len.saturating_sub(TAIL_BYTES);
    if file.seek(SeekFrom::Start(start)).is_err() {
        return (custom_title, ai_title);
    }
    let mut bytes = Vec::new();
    if file.read_to_end(&mut bytes).is_err() {
        return (custom_title, ai_title);
    }
    let text = String::from_utf8_lossy(&bytes);
    let complete = if start > 0 {
        text.split_once('\n').map_or("", |(_, rest)| rest)
    } else {
        &text
    };
    for line in complete.lines() {
        let Ok(record) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        match record.get("type").and_then(Value::as_str) {
            Some("custom-title") => {
                if let Some(title) = record.get("customTitle").and_then(Value::as_str) {
                    custom_title = Some(title.to_string());
                }
            }
            Some("ai-title") => {
                if let Some(title) = record.get("aiTitle").and_then(Value::as_str) {
                    ai_title = Some(title.to_string());
                }
            }
            _ => {}
        }
    }
    (custom_title, ai_title)
}

fn truncate_chars(text: &str, max: usize) -> String {
    let single_line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    single_line.chars().take(max).collect()
}

fn is_loaded_session_record(record: &Value) -> bool {
    let kind = record.get("type").and_then(Value::as_str);
    let is_chat = matches!(kind, Some("user") | Some("assistant"));
    let sidechain = record.get("isSidechain").and_then(Value::as_bool) == Some(true);
    let hidden = is_hidden_transcript_record(record);
    !sidechain
        && (is_task_notification(record)
            || is_compact_boundary(record)
            || (is_chat && !hidden))
}

// Walk backwards until one extra visible record proves truncation. Metadata
// in the unread prefix still takes precedence over everything in the tail.
struct TailScan {
    lines: Vec<Value>,
    truncated: bool,
    prefix_end: u64,
    first_session_id: Option<String>,
    first_cwd: Option<String>,
}

fn handle_backward_line(
    scan: &mut TailScan,
    line: &[u8],
    line_start: u64,
    max_lines: usize,
) -> bool {
    let line = line.strip_suffix(b"\r").unwrap_or(line);
    if line.is_empty() {
        return false;
    }
    let Ok(record) = serde_json::from_slice::<Value>(line) else {
        return false;
    };
    if let Some(id) = record.get("sessionId").and_then(Value::as_str) {
        if scan.first_session_id.as_deref() != Some(id) {
            scan.first_session_id = Some(id.to_string());
        }
    }
    if let Some(dir) = record.get("cwd").and_then(Value::as_str) {
        if scan.first_cwd.as_deref() != Some(dir) {
            scan.first_cwd = Some(dir.to_string());
        }
    }
    if is_loaded_session_record(&record) {
        if scan.lines.len() >= max_lines {
            scan.truncated = true;
            scan.prefix_end = line_start;
            return true;
        }
        scan.lines.push(record);
    }
    false
}

fn assemble_carried_line(prefix: &[u8], carry_parts: &mut Vec<Vec<u8>>) -> Vec<u8> {
    if prefix.is_empty() && carry_parts.len() == 1 {
        return carry_parts.pop().unwrap();
    }
    let total_len = prefix.len() + carry_parts.iter().map(Vec::len).sum::<usize>();
    let mut assembled = Vec::with_capacity(total_len);
    assembled.extend_from_slice(prefix);
    for part in carry_parts.drain(..).rev() {
        assembled.extend_from_slice(&part);
    }
    assembled
}

fn scan_tail_records(
    file: &mut File,
    file_len: u64,
    chunk_size: usize,
    max_lines: usize,
) -> Result<TailScan, String> {
    let chunk_size = chunk_size.max(1);
    let mut scan = TailScan {
        lines: Vec::new(),
        truncated: false,
        prefix_end: 0,
        first_session_id: None,
        first_cwd: None,
    };
    let mut pos = file_len;
    let mut carry_parts: Vec<Vec<u8>> = Vec::new();
    let mut buf: Vec<u8> = Vec::new();

    while pos > 0 {
        let to_read = pos.min(chunk_size as u64) as usize;
        let chunk_start = pos - to_read as u64;
        file.seek(SeekFrom::Start(chunk_start))
            .map_err(|e| e.to_string())?;
        buf.resize(to_read, 0);
        file.read_exact(&mut buf).map_err(|e| e.to_string())?;
        pos = chunk_start;

        let mut segment_end = buf.len();
        let mut saw_newline = false;
        while let Some(nl_idx) = buf[..segment_end].iter().rposition(|&b| b == b'\n') {
            let line_start = chunk_start + (nl_idx + 1) as u64;
            let tail_slice = &buf[nl_idx + 1..segment_end];
            let stop = if !saw_newline && !carry_parts.is_empty() {
                let assembled = assemble_carried_line(tail_slice, &mut carry_parts);
                handle_backward_line(&mut scan, &assembled, line_start, max_lines)
            } else {
                handle_backward_line(&mut scan, tail_slice, line_start, max_lines)
            };
            saw_newline = true;
            if stop {
                scan.lines.reverse();
                return Ok(scan);
            }
            segment_end = nl_idx;
        }

        if !saw_newline {
            carry_parts.push(std::mem::take(&mut buf));
        } else if segment_end > 0 {
            carry_parts.push(buf[..segment_end].to_vec());
        }
    }

    if !carry_parts.is_empty() {
        let assembled = assemble_carried_line(&[], &mut carry_parts);
        let _ = handle_backward_line(&mut scan, &assembled, 0, max_lines);
    }

    scan.lines.reverse();
    Ok(scan)
}

fn scan_prefix_meta(
    file: &mut File,
    prefix_end: u64,
) -> Result<(Option<String>, Option<String>), String> {
    file.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
    let mut reader = BufReader::new(Read::take(file, prefix_end));
    let mut buf = Vec::new();
    let mut session_id = None;
    let mut cwd = None;

    loop {
        buf.clear();
        let n = reader.read_until(b'\n', &mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        let Ok(record) = serde_json::from_slice::<Value>(&buf) else {
            continue;
        };
        if session_id.is_none() {
            session_id = record.get("sessionId").and_then(Value::as_str).map(String::from);
        }
        if cwd.is_none() {
            cwd = record.get("cwd").and_then(Value::as_str).map(String::from);
        }
        if session_id.is_some() && cwd.is_some() {
            break;
        }
    }

    Ok((session_id, cwd))
}

fn load_session_from_file(
    file: &mut File,
    fallback_session_id: &str,
    chunk_size: usize,
    max_lines: usize,
) -> Result<LoadedSession, String> {
    let file_len = file.metadata().map_err(|e| e.to_string())?.len();
    let scan = scan_tail_records(file, file_len, chunk_size, max_lines)?;
    let (prefix_session_id, prefix_cwd) = if scan.prefix_end > 0 {
        scan_prefix_meta(file, scan.prefix_end)?
    } else {
        (None, None)
    };
    let session_id = prefix_session_id
        .or(scan.first_session_id)
        .unwrap_or_else(|| fallback_session_id.to_string());
    let cwd = prefix_cwd.or(scan.first_cwd).unwrap_or_default();
    Ok(LoadedSession {
        session_id,
        cwd,
        truncated: scan.truncated,
        lines: scan.lines,
    })
}

pub fn load_session(projects_root: &Path, path: &Path) -> Result<LoadedSession, String> {
    let root = fs::canonicalize(projects_root).map_err(|e| e.to_string())?;
    let target = fs::canonicalize(path).map_err(|e| e.to_string())?;
    if !target.starts_with(&root) {
        return Err("会话文件不在 Claude 项目目录内".to_string());
    }
    let mut file = File::open(&target).map_err(|e| e.to_string())?;
    let fallback_session_id = target
        .file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
        .unwrap_or_default();
    load_session_from_file(
        &mut file,
        &fallback_session_id,
        TAIL_BYTES as usize,
        MAX_LOADED_LINES,
    )
}

pub(crate) fn search_claude_history(
    projects_root: &Path,
    path: Option<&Path>,
    native_id: Option<&str>,
    matcher: &mut crate::router::search::Matcher,
    cancelled: Option<&tokio::sync::watch::Receiver<bool>>,
) -> bool {
    if cancelled.is_some_and(|flag| *flag.borrow()) {
        return false;
    }
    let locate = || -> Option<PathBuf> {
        let root = fs::canonicalize(projects_root).ok()?;
        let path = match path {
            Some(path) => fs::canonicalize(path).ok()?,
            None => find_session_file(&root, native_id?).ok()?,
        };
        let relative = path.strip_prefix(&root).ok()?;
        if relative.components().count() != 2 || path.extension()? != "jsonl" {
            return None;
        }
        if native_id.is_some_and(|id| path.file_stem().and_then(|part| part.to_str()) != Some(id)) {
            return None;
        }
        Some(path)
    };
    let Some(file) = locate().and_then(|path| File::open(path).ok()) else { return false; };
    let mut reader = BufReader::new(file);
    if matcher.is_recent() {
        let Ok(len) = reader.get_ref().metadata().map(|metadata| metadata.len()) else { return false; };
        if len > TAIL_BYTES {
            // Discard the partial first record, then read the latest complete records.
            let mut partial = Vec::new();
            if reader.seek(SeekFrom::Start(len - TAIL_BYTES)).is_err()
                || Read::take(&mut reader, TAIL_BYTES).read_until(b'\n', &mut partial).is_err()
                || !scan_claude_history(&mut reader, matcher, false, cancelled)
            {
                return false;
            }
            if matcher.has_recent_context() { return true; }
            matcher.clear_recent_context();
            if reader.seek(SeekFrom::Start(0)).is_err() { return false; }
        }
    }
    scan_claude_history(reader, matcher, true, cancelled)
}

fn scan_claude_history(
    mut reader: impl BufRead,
    matcher: &mut crate::router::search::Matcher,
    absolute_index: bool,
    cancelled: Option<&tokio::sync::watch::Receiver<bool>>,
) -> bool {
    let mut line = Vec::new();
    let mut index = None;
    let mut turn_id = None;
    let mut line_count: usize = 0;
    loop {
        if line_count % 64 == 0 && cancelled.is_some_and(|flag| *flag.borrow()) {
            return false;
        }
        line_count += 1;
        line.clear();
        // Skip a large attachment without buffering its entire JSON record.
        const MAX_HISTORY_LINE: u64 = 8 * 1024 * 1024;
        let size = Read::take(&mut reader, MAX_HISTORY_LINE + 1).read_until(b'\n', &mut line);
        match size {
            Ok(0) => return true,
            Ok(size) if size as u64 > MAX_HISTORY_LINE => {
                if line.last() != Some(&b'\n') {
                    loop {
                        let Ok(buffer) = reader.fill_buf() else { return false; };
                        if buffer.is_empty() { return true; }
                        let end = buffer.iter().position(|&byte| byte == b'\n');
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
        let Ok(record) = serde_json::from_slice::<Value>(&line) else { continue; };
        if is_hidden_transcript_record(&record)
            || record["isSidechain"] == true
            || is_task_notification(&record)
        {
            continue;
        }
        let role = match record["type"].as_str() {
            Some("user") if is_visible_user_message(&record) => {
                index = Some(index.map_or(0, |i| i + 1));
                turn_id = record["uuid"].as_str().map(str::to_owned);
                "user"
            }
            Some("assistant") => "assistant",
            _ => continue,
        };
        let content = &record["message"]["content"];
        let recent = matcher.is_recent();
        let text = if let Some(text) = content.as_str() { text.to_owned() } else {
            let blocks = content.as_array().map(Vec::as_slice).unwrap_or(&[]);
            blocks.iter().enumerate()
                .filter(|(idx, block)| {
                    block["type"] == "text"
                        && (role != "user" || !crate::protocol::is_image_anchor_block_at(blocks, *idx))
                })
                .filter_map(|(_, block)| block["text"].as_str())
                .filter(|text| !is_hidden_prompt_prefix(text.trim()) && (!recent || !is_interrupted_marker(text)))
                .collect::<Vec<_>>().join("\n")
        };
        if recent && (is_hidden_prompt_prefix(text.trim()) || is_interrupted_marker(&text)) { continue; }
        matcher.add(role, &text, record["timestamp"].as_str().map(str::to_owned), turn_id.clone(), index.filter(|_| absolute_index));
    }
}

static UUID_FALLBACK_COUNTER: AtomicU64 = AtomicU64::new(1);

pub fn new_uuid_v4() -> String {
    let mut bytes = [0u8; 16];
    let filled = File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut bytes))
        .is_ok();
    if !filled {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let pid = std::process::id() as u128;
        let seq = UUID_FALLBACK_COUNTER.fetch_add(1, Ordering::Relaxed) as u128;
        let mut x = nanos ^ (pid << 64) ^ (seq.wrapping_mul(0x9e37_79b9_7f4a_7c15));
        let mut y = nanos.rotate_left(37) ^ (seq << 17) ^ 0xa076_1d64_78bd_642f;
        // SplitMix-style diffusion so sequential calls remain distinct.
        x ^= x >> 30;
        x = x.wrapping_mul(0xbf58_476d_1ce4_e5b9);
        y ^= y >> 27;
        y = y.wrapping_mul(0x94d0_49bb_1331_11eb);
        bytes[..8].copy_from_slice(&(x as u64).to_le_bytes());
        bytes[8..].copy_from_slice(&(y as u64).to_le_bytes());
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0], bytes[1], bytes[2], bytes[3],
        bytes[4], bytes[5],
        bytes[6], bytes[7],
        bytes[8], bytes[9],
        bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]
    )
}

pub fn find_session_file(projects_root: &Path, session_id: &str) -> Result<PathBuf, String> {
    if session_id.is_empty()
        || session_id.contains('/')
        || session_id.contains('\\')
        || session_id.contains("..")
        || session_id.contains('\0')
    {
        return Err("无效的会话 ID".to_string());
    }
    let root = fs::canonicalize(projects_root).map_err(|e| e.to_string())?;
    let filename = format!("{session_id}.jsonl");
    let projects = fs::read_dir(&root).map_err(|e| e.to_string())?;
    for project in projects.flatten() {
        let project_path = project.path();
        if !project_path.is_dir() {
            continue;
        }
        let candidate = project_path.join(&filename);
        if !candidate.exists() {
            continue;
        }
        let canonical = fs::canonicalize(&candidate).map_err(|e| e.to_string())?;
        if !canonical.starts_with(&root) {
            return Err("会话文件不在 Claude 项目目录内".to_string());
        }
        if canonical.is_file() {
            return Ok(canonical);
        }
    }
    Err("未找到目标会话文件".to_string())
}

fn read_jsonl_records(path: &Path) -> Result<Vec<Value>, String> {
    let file = File::open(path).map_err(|e| e.to_string())?;
    let mut records = Vec::new();
    for line in BufReader::new(file).lines().map_while(Result::ok) {
        if let Ok(record) = serde_json::from_str::<Value>(&line) {
            records.push(record);
        }
    }
    Ok(records)
}

fn is_hidden_prompt_prefix(text: &str) -> bool {
    text.starts_with("<local-command")
        || text.starts_with("<system-reminder")
        || text.starts_with("<command-")
        || text.starts_with(COMPACT_SUMMARY_PREFIX)
}

fn is_interrupted_marker(text: &str) -> bool {
    let trimmed = text.trim();
    let Some(inner) = trimmed.strip_prefix('[').and_then(|s| s.strip_suffix(']')) else {
        return false;
    };
    let lower = inner.to_ascii_lowercase();
    let Some(rest) = lower.strip_prefix("request interrupted by user") else {
        return false;
    };
    match rest.chars().next() {
        None => true,
        Some(ch) => !ch.is_ascii_alphanumeric() && ch != '_',
    }
}

fn is_visible_user_message(record: &Value) -> bool {
    if record.get("type").and_then(Value::as_str) != Some("user")
        || is_hidden_transcript_record(record)
        || record.get("isSidechain").and_then(Value::as_bool) == Some(true)
        || record.get("interruptedByCancel").and_then(Value::as_bool) == Some(true)
        || is_task_notification(record)
    {
        return false;
    }
    let Some(content) = record.get("message").and_then(|m| m.get("content")) else {
        return false;
    };
    match content {
        Value::String(text) => {
            let trimmed = text.trim();
            !trimmed.is_empty()
                && !is_hidden_prompt_prefix(trimmed)
                && !is_interrupted_marker(trimmed)
        }
        Value::Array(blocks) => blocks.iter().any(|block| {
            match block.get("type").and_then(Value::as_str) {
                Some("image") => true,
                Some("text") => block
                    .get("text")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .is_some_and(|t| {
                        !t.is_empty()
                            && !is_hidden_prompt_prefix(t)
                            && !is_interrupted_marker(t)
                    }),
                _ => false,
            }
        }),
        _ => false,
    }
}

fn is_visible_chat_record(record: &Value) -> bool {
    if record.get("isSidechain").and_then(Value::as_bool) == Some(true)
        || is_hidden_transcript_record(record)
    {
        return false;
    }
    match record.get("type").and_then(Value::as_str) {
        Some("assistant") => true,
        Some("user") => is_visible_user_message(record),
        _ => false,
    }
}

fn write_rewritten_session(
    project_dir: &Path,
    records: &[Value],
) -> Result<(String, PathBuf), String> {
    let new_id = new_uuid_v4();
    let mut rewritten: Vec<Value> = records
        .iter()
        .filter(|r| r.get("type").and_then(Value::as_str) != Some("last-prompt"))
        .cloned()
        .collect();
    for record in &mut rewritten {
        if let Some(obj) = record.as_object_mut() {
            obj.insert("sessionId".to_string(), Value::String(new_id.clone()));
        }
    }
    if let Some(last_uuid) = rewritten
        .last()
        .and_then(|r| r.get("uuid"))
        .and_then(Value::as_str)
        .map(String::from)
    {
        rewritten.push(json!({
            "type": "last-prompt",
            "leafUuid": last_uuid,
            "sessionId": new_id,
        }));
    }
    let new_path = project_dir.join(format!("{new_id}.jsonl"));
    let file = File::create(&new_path).map_err(|e| e.to_string())?;
    let mut writer = BufWriter::new(file);
    for record in &rewritten {
        serde_json::to_writer(&mut writer, record).map_err(|e| e.to_string())?;
        writer.write_all(b"\n").map_err(|e| e.to_string())?;
    }
    writer.flush().map_err(|e| e.to_string())?;
    Ok((new_id, new_path))
}

pub fn fork_session(
    projects_root: &Path,
    session_id: &str,
    target_uuid: Option<&str>,
) -> Result<LoadedSession, String> {
    let source_path = find_session_file(projects_root, session_id)?;
    let project_dir = source_path
        .parent()
        .ok_or_else(|| "无效的会话文件路径".to_string())?;
    let records = read_jsonl_records(&source_path)?;
    let kept: &[Value] = match target_uuid {
        Some(uuid) => {
            let pos = records
                .iter()
                .rposition(|r| r.get("uuid").and_then(Value::as_str) == Some(uuid))
                .ok_or_else(|| "未找到目标消息记录".to_string())?;
            &records[..=pos]
        }
        None => &records[..],
    };
    let (_new_id, new_path) = write_rewritten_session(project_dir, kept)?;
    load_session(projects_root, &new_path)
}

pub fn delete_session(projects_root: &Path, session_id: &str) -> Result<bool, String> {
    if session_id.is_empty()
        || session_id.contains('/')
        || session_id.contains('\\')
        || session_id.contains("..")
        || session_id.contains('\0')
    {
        return Err("无效的会话 ID".to_string());
    }
    if !projects_root.exists() {
        return Ok(false);
    }
    let root = fs::canonicalize(projects_root).map_err(|e| e.to_string())?;
    let filename = format!("{session_id}.jsonl");
    let projects = fs::read_dir(&root).map_err(|e| e.to_string())?;
    for project in projects.flatten() {
        let project_path = project.path();
        if !project_path.is_dir() {
            continue;
        }
        let candidate = project_path.join(&filename);
        if !candidate.exists() {
            continue;
        }
        let canonical = fs::canonicalize(&candidate).map_err(|e| e.to_string())?;
        if !canonical.starts_with(&root) {
            return Err("会话文件不在 Claude 项目目录内".to_string());
        }
        if !canonical.is_file() || canonical.extension().and_then(|e| e.to_str()) != Some("jsonl") {
            return Err("目标路径不是有效的会话文件".to_string());
        }
        fs::remove_file(&canonical).map_err(|e| e.to_string())?;
        if let Some(parent) = canonical.parent() {
            let companion = parent.join(session_id);
            if let Ok(meta) = fs::symlink_metadata(&companion) {
                if !meta.file_type().is_symlink() && companion.is_dir() {
                    if let Ok(canonical_dir) = fs::canonicalize(&companion) {
                        if canonical_dir.starts_with(&root) {
                            let _ = fs::remove_dir_all(&canonical_dir);
                        }
                    }
                }
            }
        }
        return Ok(true);
    }
    Ok(false)
}

pub fn rename_session(projects_root: &Path, session_id: &str, title: &str) -> Result<(), String> {
    let trimmed = title.trim();
    if trimmed.is_empty() {
        return Err("会话标题不能为空".to_string());
    }
    let path = find_session_file(projects_root, session_id)?;
    let mut file = File::options()
        .read(true)
        .append(true)
        .open(&path)
        .map_err(|e| e.to_string())?;
    let needs_leading_newline = match file.metadata().map(|m| m.len()) {
        Ok(len) if len > 0 => {
            let mut last = [0u8; 1];
            file.seek(SeekFrom::End(-1)).is_ok()
                && file.read_exact(&mut last).is_ok()
                && last[0] != b'\n'
        }
        _ => false,
    };
    let record = json!({
        "type": "custom-title",
        "customTitle": trimmed,
        "sessionId": session_id,
    });
    let mut line = serde_json::to_vec(&record).map_err(|e| e.to_string())?;
    line.push(b'\n');
    if needs_leading_newline {
        file.write_all(b"\n").map_err(|e| e.to_string())?;
    }
    file.write_all(&line).map_err(|e| e.to_string())?;
    file.flush().map_err(|e| e.to_string())
}

pub fn rewind_session(
    projects_root: &Path,
    session_id: &str,
    target_uuid: Option<&str>,
    user_turn_index: Option<usize>,
    user_turns_from_end: Option<usize>,
) -> Result<RewoundSession, String> {
    let source_path = find_session_file(projects_root, session_id)?;
    let project_dir = source_path
        .parent()
        .ok_or_else(|| "无效的会话文件路径".to_string())?;
    let records = read_jsonl_records(&source_path)?;

    let by_uuid = target_uuid.and_then(|uuid| {
        records
            .iter()
            .position(|r| r.get("uuid").and_then(Value::as_str) == Some(uuid))
    });
    let cut_idx = match by_uuid {
        Some(idx) => idx,
        None => {
            if let Some(from_end) = user_turns_from_end {
                records
                    .iter()
                    .enumerate()
                    .filter(|(_, r)| is_visible_user_message(r))
                    .nth_back(from_end)
                    .map(|(i, _)| i)
                    .ok_or_else(|| "未找到目标消息记录".to_string())?
            } else {
                let Some(turn_idx) = user_turn_index else {
                    return Err("未找到目标消息记录".to_string());
                };
                records
                    .iter()
                    .enumerate()
                    .filter(|(_, r)| is_visible_user_message(r))
                    .nth(turn_idx)
                    .map(|(i, _)| i)
                    .ok_or_else(|| "未找到目标消息记录".to_string())?
            }
        }
    };

    let kept = &records[..cut_idx];
    if !kept.iter().any(is_visible_chat_record) {
        return Ok(RewoundSession {
            session_id: None,
            path: None,
        });
    }

    let (new_id, new_path) = write_rewritten_session(project_dir, kept)?;
    Ok(RewoundSession {
        session_id: Some(new_id),
        path: Some(new_path.to_string_lossy().into_owned()),
    })
}

fn valid_claude_subagent_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn parse_iso_timestamp_ms(raw: &str) -> Option<u64> {
    let s = raw.trim();
    if s.len() < 19 {
        return None;
    }
    let bytes = s.as_bytes();
    if bytes.get(4) != Some(&b'-')
        || bytes.get(7) != Some(&b'-')
        || !matches!(bytes.get(10), Some(b'T' | b' '))
        || bytes.get(13) != Some(&b':')
        || bytes.get(16) != Some(&b':')
    {
        return None;
    }
    let year: i64 = s[0..4].parse().ok()?;
    let month: u32 = s[5..7].parse().ok()?;
    let day: u32 = s[8..10].parse().ok()?;
    let hour: u64 = s[11..13].parse().ok()?;
    let min: u64 = s[14..16].parse().ok()?;
    let sec: u64 = s[17..19].parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || min > 59 || sec > 60 {
        return None;
    }
    let mut frac_ms: u64 = 0;
    let mut rest = &s[19..];
    if let Some(after_dot) = rest.strip_prefix('.') {
        let digits: String = after_dot.chars().take_while(|c| c.is_ascii_digit()).collect();
        if !digits.is_empty() {
            let mut padded = digits.clone();
            while padded.len() < 3 {
                padded.push('0');
            }
            frac_ms = padded[..3].parse().unwrap_or(0);
            rest = &after_dot[digits.len()..];
        }
    }
    let mut tz_offset_secs: i64 = 0;
    if !rest.is_empty() && rest != "Z" && rest != "z" {
        if let Some(sign) = rest.as_bytes().first().copied().filter(|&b| b == b'+' || b == b'-') {
            let tz = &rest[1..];
            let (hh, mm) = if let Some((h, m)) = tz.split_once(':') {
                (h.parse::<i64>().ok()?, m.parse::<i64>().ok()?)
            } else if tz.len() == 4 {
                (tz[0..2].parse::<i64>().ok()?, tz[2..4].parse::<i64>().ok()?)
            } else {
                return None;
            };
            let abs_off = hh * 3600 + mm * 60;
            tz_offset_secs = if sign == b'+' { abs_off } else { -abs_off };
        } else {
            return None;
        }
    }

    // Howard Hinnant's civil-from-days inverse for UTC epoch seconds.
    let y = year - i64::from(month <= 2);
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let m = month as i64;
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + (day as i64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    let secs = days * 86400 + (hour as i64) * 3600 + (min as i64) * 60 + (sec as i64) - tz_offset_secs;
    if secs < 0 {
        return None;
    }
    Some((secs as u64).saturating_mul(1000).saturating_add(frac_ms))
}

fn record_timestamp_ms(record: &Value) -> Option<u64> {
    match record.get("timestamp") {
        Some(Value::Number(n)) => n.as_u64(),
        Some(Value::String(s)) => parse_iso_timestamp_ms(s),
        _ => None,
    }
}

fn extract_agent_id_from_text(text: &str) -> Option<String> {
    let idx = text.find("agentId:")?;
    let rest = text[idx + "agentId:".len()..].trim_start();
    let candidate: String = rest
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    let clean = candidate.strip_prefix("agent-").unwrap_or(&candidate);
    valid_claude_subagent_id(clean).then(|| clean.to_owned())
}

struct ParentSubagentLink {
    tool_use_id: String,
    name: Option<String>,
    role: Option<String>,
    model: Option<String>,
    prompt: Option<String>,
    status: String,
}

fn scan_parent_subagent_links(parent_file: &Path) -> HashMap<String, ParentSubagentLink> {
    let Ok(file) = File::open(parent_file) else {
        return HashMap::new();
    };
    let mut tool_inputs: HashMap<String, Value> = HashMap::new();
    let mut links: HashMap<String, ParentSubagentLink> = HashMap::new();

    for line in BufReader::new(file).lines().map_while(Result::ok) {
        let Ok(record) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let kind = record.get("type").and_then(Value::as_str);
        if kind == Some("assistant") {
            if let Some(blocks) = record.pointer("/message/content").and_then(Value::as_array) {
                for block in blocks {
                    if block.get("type").and_then(Value::as_str) != Some("tool_use") {
                        continue;
                    }
                    let tool_name = block.get("name").and_then(Value::as_str).unwrap_or_default();
                    if !matches!(tool_name, "Agent" | "Task") {
                        continue;
                    }
                    if let Some(id) = block.get("id").and_then(Value::as_str) {
                        tool_inputs.insert(id.to_owned(), block["input"].clone());
                    }
                }
            }
            continue;
        }
        if kind == Some("user") {
            let tool_result_agent = record
                .pointer("/toolUseResult/agentId")
                .and_then(Value::as_str)
                .map(|raw| raw.strip_prefix("agent-").unwrap_or(raw).to_owned())
                .filter(|id| valid_claude_subagent_id(id));
            let result_status = record
                .pointer("/toolUseResult/status")
                .and_then(Value::as_str)
                .map(|s| match s {
                    "error" | "failed" => "failed",
                    "interrupted" | "cancelled" | "stopped" => "interrupted",
                    _ => "completed",
                })
                .unwrap_or("completed");

            let Some(blocks) = record.pointer("/message/content").and_then(Value::as_array) else {
                continue;
            };
            for block in blocks {
                if block.get("type").and_then(Value::as_str) != Some("tool_result") {
                    continue;
                }
                let Some(tool_use_id) = block.get("tool_use_id").and_then(Value::as_str) else {
                    continue;
                };
                let Some(input) = tool_inputs.get(tool_use_id) else {
                    continue;
                };
                let agent_id = tool_result_agent.clone().or_else(|| {
                    block
                        .get("content")
                        .and_then(Value::as_str)
                        .and_then(extract_agent_id_from_text)
                        .or_else(|| {
                            block
                                .get("content")
                                .and_then(Value::as_array)
                                .and_then(|arr| {
                                    arr.iter().find_map(|part| {
                                        part.get("text")
                                            .and_then(Value::as_str)
                                            .and_then(extract_agent_id_from_text)
                                    })
                                })
                        })
                });
                let Some(agent_id) = agent_id else {
                    continue;
                };
                let is_err = block.get("is_error").and_then(Value::as_bool) == Some(true);
                let status = if is_err { "failed" } else { result_status }.to_owned();
                let str_opt = |k: &str| {
                    input
                        .get(k)
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                };
                let name = str_opt("name")
                    .or_else(|| str_opt("description"))
                    .or_else(|| str_opt("subagent_type"));
                links.insert(
                    agent_id,
                    ParentSubagentLink {
                        tool_use_id: tool_use_id.to_owned(),
                        name,
                        role: str_opt("subagent_type"),
                        model: str_opt("model"),
                        prompt: str_opt("prompt"),
                        status,
                    },
                );
            }
        }
    }
    links
}

fn summarize_claude_subagent_file(
    path: &Path,
    agent_id: &str,
    link: Option<&ParentSubagentLink>,
) -> Option<SubagentSummary> {
    let file = File::open(path).ok()?;
    let mut created_at_ms: Option<u64> = None;
    let mut updated_at_ms: Option<u64> = None;
    let mut model: Option<String> = None;
    let mut first_prompt: Option<String> = None;

    for line in BufReader::new(file).lines().map_while(Result::ok) {
        let Ok(record) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if let Some(ts) = record_timestamp_ms(&record) {
            if created_at_ms.is_none() {
                created_at_ms = Some(ts);
            }
            updated_at_ms = Some(ts);
        }
        let kind = record.get("type").and_then(Value::as_str);
        if kind == Some("assistant") && model.is_none() {
            if let Some(m) = record
                .pointer("/message/model")
                .and_then(Value::as_str)
                .filter(|m| !m.is_empty() && *m != "<synthetic>")
            {
                model = Some(m.to_owned());
            }
        }
        if kind == Some("user")
            && first_prompt.is_none()
            && !is_hidden_transcript_record(&record)
        {
            if let Some(content) = record.pointer("/message/content") {
                let text = match content {
                    Value::String(s) => Some(s.as_str()),
                    Value::Array(blocks) => blocks.iter().enumerate().find_map(|(idx, b)| {
                        (b.get("type").and_then(Value::as_str) == Some("text")
                            && !crate::protocol::is_image_anchor_block_at(blocks, idx))
                            .then(|| b.get("text").and_then(Value::as_str))
                            .flatten()
                    }),
                    _ => None,
                };
                if let Some(t) = text.map(str::trim).filter(|s| !s.is_empty() && !is_hidden_prompt_prefix(s)) {
                    first_prompt = Some(truncate_chars(t, 240));
                }
            }
        }
    }

    let modified_ms = fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64);

    let short_id = &agent_id[..agent_id.len().min(8)];
    let name = link
        .and_then(|l| l.name.clone())
        .unwrap_or_else(|| format!("Agent {short_id}"));

    Some(SubagentSummary {
        id: agent_id.to_owned(),
        session_id: agent_id.to_owned(),
        parent_subagent_id: None,
        tool_use_id: link.map(|l| l.tool_use_id.clone()),
        name,
        path: None,
        role: link.and_then(|l| l.role.clone()),
        model: model.or_else(|| link.and_then(|l| l.model.clone())),
        effort: None,
        status: link
            .map(|l| l.status.clone())
            .unwrap_or_else(|| "completed".to_owned()),
        created_at_ms: created_at_ms.or(modified_ms),
        updated_at_ms: updated_at_ms.or(modified_ms),
        prompt: link.and_then(|l| l.prompt.clone()).or(first_prompt),
        latest_activity: None,
        inspectable: true,
    })
}

pub fn list_claude_subagents(
    projects_root: &Path,
    session_id: &str,
) -> Result<Vec<SubagentSummary>, String> {
    if !valid_claude_subagent_id(session_id) {
        return Err("无效的会话 ID".to_string());
    }
    if !projects_root.exists() {
        return Ok(Vec::new());
    }
    let Ok(parent_file) = find_session_file(projects_root, session_id) else {
        return Ok(Vec::new());
    };
    let subagents_dir = parent_file.with_extension("").join("subagents");
    if !subagents_dir.exists() || !subagents_dir.is_dir() {
        return Ok(Vec::new());
    }
    let root = fs::canonicalize(projects_root).map_err(|e| e.to_string())?;
    let canon_dir = fs::canonicalize(&subagents_dir).map_err(|e| e.to_string())?;
    if !canon_dir.starts_with(&root) {
        return Err("子代理目录不在 Claude 项目目录内".to_string());
    }

    let links = scan_parent_subagent_links(&parent_file);
    let mut out = Vec::new();
    let entries = fs::read_dir(&canon_dir).map_err(|e| e.to_string())?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
            continue;
        }
        let Ok(canon_file) = fs::canonicalize(&path) else {
            continue;
        };
        if !canon_file.starts_with(&canon_dir) || !canon_file.is_file() {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        let Some(agent_id) = stem.strip_prefix("agent-") else {
            continue;
        };
        if !valid_claude_subagent_id(agent_id) {
            continue;
        }
        if let Some(summary) =
            summarize_claude_subagent_file(&canon_file, agent_id, links.get(agent_id))
        {
            out.push(summary);
        }
    }
    out.sort_by(|a, b| a.created_at_ms.cmp(&b.created_at_ms).then_with(|| a.id.cmp(&b.id)));
    Ok(out)
}

pub fn load_claude_subagent(
    projects_root: &Path,
    parent_session_id: &str,
    agent_id: &str,
) -> Result<LoadedSubagentSession, String> {
    let clean_agent = agent_id.strip_prefix("agent-").unwrap_or(agent_id);
    if !valid_claude_subagent_id(parent_session_id) || !valid_claude_subagent_id(clean_agent) {
        return Err("无效的子代理会话 ID".to_string());
    }
    let parent_file = find_session_file(projects_root, parent_session_id)?;
    let root = fs::canonicalize(projects_root).map_err(|e| e.to_string())?;
    let subagents_dir = parent_file.with_extension("").join("subagents");
    let canon_dir = fs::canonicalize(&subagents_dir)
        .map_err(|_| "未找到子代理日志目录".to_string())?;
    if !canon_dir.starts_with(&root) || !canon_dir.is_dir() {
        return Err("子代理目录不在 Claude 项目目录内".to_string());
    }
    let candidate = canon_dir.join(format!("agent-{clean_agent}.jsonl"));
    let target = fs::canonicalize(&candidate)
        .map_err(|_| "未找到该子代理的会话记录".to_string())?;
    if !target.starts_with(&canon_dir) || !target.is_file() {
        return Err("子代理会话文件不在受允许目录内".to_string());
    }

    let links = scan_parent_subagent_links(&parent_file);
    let link = links.get(clean_agent);

    let file = File::open(&target).map_err(|e| e.to_string())?;
    let mut lines: Vec<Value> = Vec::new();
    let mut model: Option<String> = None;
    let mut first_ts: Option<u64> = None;
    let mut last_ts: Option<u64> = None;

    for line in BufReader::new(file).lines().map_while(Result::ok) {
        let Ok(mut record) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if let Some(ts) = record_timestamp_ms(&record) {
            if first_ts.is_none() {
                first_ts = Some(ts);
            }
            last_ts = Some(ts);
        }
        let kind = record.get("type").and_then(Value::as_str);
        let is_chat = matches!(kind, Some("user") | Some("assistant"));
        let hidden = is_hidden_transcript_record(&record);
        if is_compact_boundary(&record) || (is_chat && !hidden) {
            if kind == Some("assistant") && model.is_none() {
                if let Some(m) = record
                    .pointer("/message/model")
                    .and_then(Value::as_str)
                    .filter(|m| !m.is_empty() && *m != "<synthetic>")
                {
                    model = Some(m.to_owned());
                }
            }
            if let Some(obj) = record.as_object_mut() {
                // Subagent history files set isSidechain: true, which main-session
                // reducers skip; strip it so the subagent viewer replays the full thread.
                obj.remove("isSidechain");
            }
            lines.push(record);
        }
    }
    if lines.len() > MAX_LOADED_LINES {
        lines.drain(..lines.len() - MAX_LOADED_LINES);
    }
    let status = link.map(|l| l.status.clone());
    let is_running = status.as_deref() == Some("running");
    let duration_ms = if is_running {
        None
    } else {
        first_ts.zip(last_ts).and_then(|(s, e)| (e >= s).then_some(e - s))
    };
    let active_started_at_ms = if is_running { first_ts } else { None };

    Ok(LoadedSubagentSession {
        protocol: "claude".to_owned(),
        subagent_id: clean_agent.to_owned(),
        session_id: clean_agent.to_owned(),
        name: link.and_then(|l| l.name.clone()),
        path: None,
        role: link.and_then(|l| l.role.clone()),
        model: model.or_else(|| link.and_then(|l| l.model.clone())),
        effort: None,
        status,
        duration_ms,
        active_started_at_ms,
        revision: None,
        unchanged: None,
        updates: Vec::new(),
        claude_lines: lines,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, SystemTime};

    fn fixture_root() -> std::path::PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/history/projects")
    }

    #[test]
    fn lists_only_sessions_with_a_real_prompt_and_prefers_custom_title() {
        let sessions = list_sessions(&fixture_root());
        let ids: Vec<&str> = sessions.iter().map(|s| s.id.as_str()).collect();
        assert!(!ids.contains(&"no-prompt"));
        let titled = sessions.iter().find(|s| s.id == "titled").unwrap();
        assert_eq!(titled.title, "Renamed by user");
        assert_eq!(titled.custom_title, Some(true));
        assert_eq!(titled.cwd, "/Users/demo/app");
        assert_eq!(titled.project_name, "app");
    }

    #[test]
    fn falls_back_to_ai_title_then_first_prompt() {
        let sessions = list_sessions(&fixture_root());
        let ai = sessions.iter().find(|s| s.id == "ai-titled").unwrap();
        assert_eq!(ai.title, "Fix login redirect");
        assert_eq!(ai.custom_title, None);
        let untitled = sessions.iter().find(|s| s.id == "untitled").unwrap();
        assert_eq!(untitled.title, "list the failing tests please");
    }

    #[test]
    fn orders_newest_first() {
        let dir = std::env::temp_dir().join(format!("claude-helm-history-{}", std::process::id()));
        let project = dir.join("-tmp-demo");
        fs::create_dir_all(&project).unwrap();
        let line = r#"{"type":"user","message":{"role":"user","content":"hi"},"cwd":"/tmp/demo"}"#;
        let old = project.join("old.jsonl");
        let new = project.join("new.jsonl");
        fs::write(&old, format!("{line}\n")).unwrap();
        fs::write(&new, format!("{line}\n")).unwrap();
        File::options().write(true).open(&old).unwrap().set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(1_000)).unwrap();
        File::options().write(true).open(&new).unwrap().set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(2_000)).unwrap();
        let sessions = list_sessions(&dir);
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(sessions.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(), vec!["new", "old"]);
    }

    #[test]
    fn load_keeps_only_visible_chat_records() {
        let loaded = load_session(&fixture_root(), &fixture_root().join("-Users-demo-app/titled.jsonl")).unwrap();
        assert_eq!(loaded.session_id, "titled");
        assert_eq!(loaded.cwd, "/Users/demo/app");
        assert!(!loaded.truncated);
        let types: Vec<&str> = loaded.lines.iter().filter_map(|l| l["type"].as_str()).collect();
        assert_eq!(types, vec!["user", "assistant"]);
    }

    #[test]
    fn load_refuses_paths_outside_projects_root() {
        let outside = Path::new(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml");
        assert!(load_session(&fixture_root(), &outside).is_err());
    }

    fn temp_projects_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "claude-helm-history-{name}-{}-{}",
            std::process::id(),
            new_uuid_v4()
        ));
        fs::create_dir_all(dir.join("-Users-demo-app")).unwrap();
        dir
    }

    fn write_sample_session(dir: &Path, id: &str) {
        let lines = [
            json!({"type":"user","isMeta":true,"message":{"role":"user","content":"<system-reminder>ctx</system-reminder>"},"uuid":"m1","sessionId":id,"cwd":"/Users/demo/app"}),
            json!({"type":"user","message":{"role":"user","content":"first question"},"uuid":"u1","sessionId":id,"cwd":"/Users/demo/app"}),
            json!({"type":"assistant","message":{"id":"msg_1","role":"assistant","content":[{"type":"text","text":"first answer"}]},"uuid":"a1","sessionId":id,"cwd":"/Users/demo/app"}),
            json!({"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"tu1","content":"ok"}]},"uuid":"tr1","sessionId":id,"cwd":"/Users/demo/app"}),
            json!({"type":"user","message":{"role":"user","content":"second question"},"uuid":"u2","sessionId":id,"cwd":"/Users/demo/app"}),
            json!({"type":"assistant","message":{"id":"msg_2","role":"assistant","content":[{"type":"text","text":"second answer"}]},"uuid":"a2","sessionId":id,"cwd":"/Users/demo/app"}),
            json!({"type":"last-prompt","leafUuid":"a2","sessionId":id}),
        ];
        let body = lines
            .iter()
            .map(|v| serde_json::to_string(v).unwrap())
            .collect::<Vec<_>>()
            .join("\n")
            + "\n";
        fs::write(dir.join("-Users-demo-app").join(format!("{id}.jsonl")), body).unwrap();
    }

    #[test]
    fn history_keeps_task_notices_without_counting_them_as_user_prompts() {
        let dir = temp_projects_dir("task-notices");
        let path = dir.join("-Users-demo-app").join("task-notices.jsonl");
        let notification = json!({
            "type":"user", "uuid":"task-1", "isMeta":true, "origin":{"kind":"task-notification"},
            "message":{"role":"user","content":"<task-notification><status>stopped</status></task-notification>"}
        });
        let skill = json!({
            "type":"user", "uuid":"skill-1", "isMeta":true,
            "message":{"role":"user","content":"Base directory for this skill: /skills/browser-demo"}
        });
        let prompt = json!({"type":"user","uuid":"user-1","message":{"role":"user","content":"继续"}});
        let body = format!("{notification}\n{skill}\n{prompt}\n");
        fs::write(&path, &body).unwrap();

        let loaded = load_session(&dir, &path).unwrap();
        assert_eq!(loaded.lines, [notification.clone(), prompt]);
        // The recorded form of a task notification can omit isMeta.
        let mut notification_without_meta = notification;
        notification_without_meta.as_object_mut().unwrap().remove("isMeta");
        assert_eq!(real_user_prompt(&notification_without_meta), None);
        assert!(!is_visible_user_message(&notification_without_meta));
        assert_eq!(fs::read_to_string(&path).unwrap(), body);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn history_drops_compact_summary_and_keeps_compact_boundary() {
        let dir = temp_projects_dir("compact-summary");
        let path = dir.join("-Users-demo-app").join("compact-summary.jsonl");
        let first = json!({"type":"user","uuid":"u1","sessionId":"compact-summary","cwd":"/Users/demo/app","message":{"role":"user","content":"first prompt"}});
        let boundary = json!({"type":"system","subtype":"compact_boundary","uuid":"cb1","sessionId":"compact-summary","cwd":"/Users/demo/app","isSidechain":false});
        let summary = json!({
            "type":"user",
            "uuid":"cs1",
            "sessionId":"compact-summary",
            "cwd":"/Users/demo/app",
            "isSidechain":false,
            "isCompactSummary":true,
            "isVisibleInTranscriptOnly":true,
            "message":{"role":"user","content":"This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary:\n- Task"}
        });
        let second = json!({"type":"user","uuid":"u2","sessionId":"compact-summary","cwd":"/Users/demo/app","message":{"role":"user","content":"next prompt"}});
        let body = format!("{first}\n{boundary}\n{summary}\n{second}\n");
        fs::write(&path, &body).unwrap();

        let loaded = load_session(&dir, &path).unwrap();
        assert_eq!(loaded.lines, [first, boundary, second]);
        assert_eq!(real_user_prompt(&summary), None);
        assert!(!is_visible_user_message(&summary));
        assert!(!is_visible_chat_record(&summary));

        let mut summary_without_flags = summary;
        summary_without_flags.as_object_mut().unwrap().remove("isCompactSummary");
        summary_without_flags.as_object_mut().unwrap().remove("isVisibleInTranscriptOnly");
        assert_eq!(real_user_prompt(&summary_without_flags), None);
        assert!(!is_visible_user_message(&summary_without_flags));

        let rewound = rewind_session(&dir, "compact-summary", None, Some(1), None).unwrap();
        let rewound_loaded = load_session(&dir, Path::new(rewound.path.as_deref().unwrap())).unwrap();
        assert_eq!(rewound_loaded.lines.len(), 2);
        assert_eq!(rewound_loaded.lines[0]["uuid"], "u1");
        assert_eq!(rewound_loaded.lines[1]["subtype"], "compact_boundary");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn new_uuid_v4_has_valid_shape_and_uniqueness() {
        let a = new_uuid_v4();
        let b = new_uuid_v4();
        assert_ne!(a, b);
        assert_eq!(a.len(), 36);
        assert_eq!(&a[14..15], "4");
        let variant = u8::from_str_radix(&a[19..20], 16).unwrap();
        assert!((0x8..=0xb).contains(&variant));
    }

    #[test]
    fn find_session_file_rejects_traversal() {
        let dir = temp_projects_dir("traversal");
        write_sample_session(&dir, "base");
        assert!(find_session_file(&dir, "../base").is_err());
        assert!(find_session_file(&dir, "a/b").is_err());
        assert!(find_session_file(&dir, "a\\b").is_err());
        assert!(find_session_file(&dir, "").is_err());
        assert!(find_session_file(&dir, "base").is_ok());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn fork_session_mid_and_full_session() {
        let dir = temp_projects_dir("fork");
        write_sample_session(&dir, "orig");

        // Mid-session fork at a1
        let mid = fork_session(&dir, "orig", Some("a1")).unwrap();
        assert_ne!(mid.session_id, "orig");
        let mid_uuids: Vec<&str> = mid
            .lines
            .iter()
            .filter_map(|l| l["uuid"].as_str())
            .collect();
        assert_eq!(mid_uuids, vec!["u1", "a1"]);
        assert!(mid.lines.iter().all(|l| l["sessionId"] == mid.session_id));

        let mid_file = find_session_file(&dir, &mid.session_id).unwrap();
        let raw = read_jsonl_records(&mid_file).unwrap();
        assert_eq!(raw.last().unwrap()["type"], "last-prompt");
        assert_eq!(raw.last().unwrap()["leafUuid"], "a1");
        assert_eq!(raw.last().unwrap()["sessionId"], mid.session_id);

        // Full-session fork
        let full = fork_session(&dir, "orig", None).unwrap();
        assert_ne!(full.session_id, "orig");
        assert_ne!(full.session_id, mid.session_id);
        let full_uuids: Vec<&str> = full
            .lines
            .iter()
            .filter_map(|l| l["uuid"].as_str())
            .collect();
        assert_eq!(full_uuids, vec!["u1", "a1", "tr1", "u2", "a2"]);
        let full_file = find_session_file(&dir, &full.session_id).unwrap();
        let full_raw = read_jsonl_records(&full_file).unwrap();
        assert_eq!(
            full_raw
                .iter()
                .filter(|r| r["type"] == "last-prompt")
                .count(),
            1
        );
        assert_eq!(full_raw.last().unwrap()["leafUuid"], "a2");

        // Missing uuid fails
        assert!(fork_session(&dir, "orig", Some("does-not-exist")).is_err());

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn rewind_session_turns_from_end_survives_truncated_head_and_missing_uuid() {
        let dir = temp_projects_dir("rewind-from-end");
        let file_path = dir.join("-Users-demo-app").join("long-sess.jsonl");
        let mut lines = Vec::new();
        for i in 0..10 {
            lines.push(json!({
                "type": "user",
                "message": { "role": "user", "content": format!("q{i}") },
                "sessionId": "long-sess",
                "cwd": "/path/to/app"
            }));
            lines.push(json!({
                "type": "assistant",
                "message": { "role": "assistant", "content": [{ "type": "text", "text": format!("a{i}") }] },
                "uuid": format!("a{i}"),
                "sessionId": "long-sess",
                "cwd": "/path/to/app"
            }));
        }
        let body = lines.iter().map(|v| serde_json::to_string(v).unwrap()).collect::<Vec<_>>().join("\n") + "\n";
        fs::write(&file_path, body).unwrap();

        let rewound = rewind_session(&dir, "long-sess", None, Some(1), Some(2)).unwrap();
        let new_path = PathBuf::from(rewound.path.unwrap());
        let raw = read_jsonl_records(&new_path).unwrap();
        let prompts: Vec<&str> = raw
            .iter()
            .filter(|r| is_visible_user_message(r))
            .filter_map(|r| r["message"]["content"].as_str())
            .collect();
        assert_eq!(prompts, vec!["q0", "q1", "q2", "q3", "q4", "q5", "q6"]);

        assert!(rewind_session(&dir, "long-sess", None, Some(0), Some(99)).is_err());
        assert!(file_path.exists());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn rewind_session_handles_first_turn_later_turn_and_turn_index_fallback() {
        let dir = temp_projects_dir("rewind");
        write_sample_session(&dir, "orig");

        // Rewinding to the first visible user turn yields None (nothing visible remains before it)
        let first = rewind_session(&dir, "orig", Some("u1"), Some(0), None).unwrap();
        assert_eq!(
            first,
            RewoundSession {
                session_id: None,
                path: None,
            }
        );

        // Rewinding via user_turn_index fallback (turn 1 == u2, skipping tool_result tr1)
        let second = rewind_session(&dir, "orig", Some("missing-uuid"), Some(1), None).unwrap();
        let new_id = second.session_id.expect("new session id");
        let new_path = PathBuf::from(second.path.expect("new path"));
        let loaded = load_session(&dir, &new_path).unwrap();
        assert_eq!(loaded.session_id, new_id);
        let uuids: Vec<&str> = loaded
            .lines
            .iter()
            .filter_map(|l| l["uuid"].as_str())
            .collect();
        assert_eq!(uuids, vec!["u1", "a1", "tr1"]);
        let raw = read_jsonl_records(&new_path).unwrap();
        assert_eq!(raw.last().unwrap()["type"], "last-prompt");
        assert_eq!(raw.last().unwrap()["leafUuid"], "tr1");

        // Path traversal rejected
        assert!(rewind_session(&dir, "../orig", None, Some(0), None).is_err());

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn rename_session_appends_custom_title_and_validates_inputs() {
        let dir = temp_projects_dir("rename");
        write_sample_session(&dir, "orig");

        rename_session(&dir, "orig", "  New Session Name  ").unwrap();
        let sessions = list_sessions(&dir);
        let found = sessions.iter().find(|s| s.id == "orig").unwrap();
        assert_eq!(found.title, "New Session Name");

        // Second rename overrides the first custom title
        rename_session(&dir, "orig", "Updated Again").unwrap();
        let sessions = list_sessions(&dir);
        let found = sessions.iter().find(|s| s.id == "orig").unwrap();
        assert_eq!(found.title, "Updated Again");

        // File without trailing newline still produces valid JSONL
        let no_nl_path = dir.join("-Users-demo-app").join("no-nl.jsonl");
        fs::write(
            &no_nl_path,
            r#"{"type":"user","message":{"role":"user","content":"hello"},"cwd":"/Users/demo/app","sessionId":"no-nl"}"#,
        )
        .unwrap();
        rename_session(&dir, "no-nl", "Clean Title").unwrap();
        let sessions = list_sessions(&dir);
        assert_eq!(
            sessions.iter().find(|s| s.id == "no-nl").unwrap().title,
            "Clean Title"
        );
        let loaded = load_session(&dir, &no_nl_path).unwrap();
        assert_eq!(loaded.lines.len(), 1);

        // Rejects empty/whitespace titles, unknown ids, and traversal
        assert!(rename_session(&dir, "orig", "   ").is_err());
        assert!(rename_session(&dir, "missing", "Valid").is_err());
        assert!(rename_session(&dir, "../orig", "Valid").is_err());
        assert!(rename_session(&dir, "a/b", "Valid").is_err());

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn delete_session_removes_jsonl_and_companion_dir_and_enforces_safety() {
        let dir = temp_projects_dir("delete");
        write_sample_session(&dir, "target");
        write_sample_session(&dir, "keep");

        // Create a real companion directory with nested subagent artifact
        let project_dir = dir.join("-Users-demo-app");
        let companion = project_dir.join("target");
        fs::create_dir_all(companion.join("subagents")).unwrap();
        fs::write(companion.join("subagents/agent-1.jsonl"), "{}\n").unwrap();

        assert!(list_sessions(&dir).iter().any(|s| s.id == "target"));
        assert_eq!(delete_session(&dir, "target").unwrap(), true);
        assert!(!project_dir.join("target.jsonl").exists());
        assert!(!companion.exists());
        assert!(!list_sessions(&dir).iter().any(|s| s.id == "target"));
        assert!(list_sessions(&dir).iter().any(|s| s.id == "keep"));

        // Deleting an already-deleted or missing session returns Ok(false)
        assert_eq!(delete_session(&dir, "target").unwrap(), false);
        assert_eq!(delete_session(&dir, "never-existed").unwrap(), false);

        // Missing projects_root returns Ok(false)
        let nonexistent_root = dir.join("does-not-exist");
        assert_eq!(delete_session(&nonexistent_root, "any").unwrap(), false);

        // Rejects invalid/traversal session IDs
        assert!(delete_session(&dir, "").is_err());
        assert!(delete_session(&dir, "../keep").is_err());
        assert!(delete_session(&dir, "a/b").is_err());
        assert!(delete_session(&dir, "a\\b").is_err());
        assert!(delete_session(&dir, "bad\0id").is_err());

        // Symlinked companion directory pointing outside projects_root must NOT be deleted
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let outside = std::env::temp_dir().join(format!(
                "claude-helm-outside-{}-{}",
                std::process::id(),
                new_uuid_v4()
            ));
            fs::create_dir_all(&outside).unwrap();
            let marker = outside.join("keep.txt");
            fs::write(&marker, "precious").unwrap();

            write_sample_session(&dir, "sym-sess");
            symlink(&outside, project_dir.join("sym-sess")).unwrap();

            assert_eq!(delete_session(&dir, "sym-sess").unwrap(), true);
            assert!(!project_dir.join("sym-sess.jsonl").exists());
            assert!(marker.exists(), "symlink target outside projects_root must remain intact");

            // Symlinked .jsonl pointing outside projects_root must be rejected
            let outside_jsonl = outside.join("escape.jsonl");
            fs::write(&outside_jsonl, "{}\n").unwrap();
            symlink(&outside_jsonl, project_dir.join("escape-link.jsonl")).unwrap();
            assert!(delete_session(&dir, "escape-link").is_err());
            assert!(outside_jsonl.exists());

            fs::remove_dir_all(&outside).unwrap();
        }

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn interrupted_user_markers_are_skipped_for_titles_and_rewind_index_but_kept_in_loaded_history() {
        assert!(is_interrupted_marker("[Request interrupted by user]"));
        assert!(is_interrupted_marker("  [Request interrupted by user for tool use]  "));
        assert!(!is_interrupted_marker("请修复 [Request interrupted by user] 显示问题"));
        assert!(!is_interrupted_marker("[中文测试中文测试中文测试中文测试中文测试]"));

        let dir = temp_projects_dir("interrupted-markers");
        let project_dir = dir.join("-Users-demo-app");

        // Session with ONLY a synthetic interrupt marker should not appear as a titled session
        let only_cancel = project_dir.join("only-cancel.jsonl");
        let only_cancel_line = json!({
            "type": "user",
            "interruptedByCancel": true,
            "message": { "role": "user", "content": [{"type": "text", "text": "[Request interrupted by user]"}] },
            "uuid": "c0",
            "sessionId": "only-cancel",
            "cwd": "/Users/demo/app",
        });
        fs::write(&only_cancel, format!("{}\n", serde_json::to_string(&only_cancel_line).unwrap())).unwrap();

        // Session where turn 1 is interrupted, followed by turn 2
        let sess_path = project_dir.join("interrupted-sess.jsonl");
        let lines = [
            json!({"type":"user","interruptedByCancel":true,"message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user]"}]},"uuid":"c-pre","sessionId":"interrupted-sess","cwd":"/Users/demo/app"}),
            json!({"type":"user","message":{"role":"user","content":"你帮我来做吧"},"uuid":"u1","sessionId":"interrupted-sess","cwd":"/Users/demo/app"}),
            json!({"type":"user","interruptedByCancel":true,"message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user]"}]},"uuid":"c1","sessionId":"interrupted-sess","cwd":"/Users/demo/app"}),
            json!({"type":"user","message":{"role":"user","content":"换一个方向"},"uuid":"u2","sessionId":"interrupted-sess","cwd":"/Users/demo/app"}),
            json!({"type":"assistant","message":{"id":"msg_2","role":"assistant","content":[{"type":"text","text":"好的"}]},"uuid":"a2","sessionId":"interrupted-sess","cwd":"/Users/demo/app"}),
        ];
        let body = lines
            .iter()
            .map(|v| serde_json::to_string(v).unwrap())
            .collect::<Vec<_>>()
            .join("\n")
            + "\n";
        fs::write(&sess_path, body).unwrap();

        let sessions = list_sessions(&dir);
        assert!(!sessions.iter().any(|s| s.id == "only-cancel"));
        let found = sessions.iter().find(|s| s.id == "interrupted-sess").unwrap();
        assert_eq!(found.title, "你帮我来做吧");

        // load_session preserves the interrupted marker so the frontend renders the cancellation notice
        let loaded = load_session(&dir, &sess_path).unwrap();
        assert_eq!(loaded.lines.len(), 5);

        // rewind_session by user_turn_index=1 skips synthetic interrupt markers and cuts before u2
        let rewound = rewind_session(&dir, "interrupted-sess", Some("missing-uuid"), Some(1), None).unwrap();
        let rewound_path = PathBuf::from(rewound.path.expect("rewound path"));
        let rewound_loaded = load_session(&dir, &rewound_path).unwrap();
        let uuids: Vec<&str> = rewound_loaded
            .lines
            .iter()
            .filter_map(|l| l["uuid"].as_str())
            .collect();
        assert_eq!(uuids, vec!["c-pre", "u1", "c1"]);

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn lists_and_loads_claude_subagents_with_parent_correlation_and_path_checks() {
        let dir = temp_projects_dir("subagents");
        let project_dir = dir.join("-Users-demo-app");
        let parent_path = project_dir.join("sess-main.jsonl");
        let parent_lines = [
            json!({
                "type": "user",
                "uuid": "u-main",
                "sessionId": "sess-main",
                "cwd": "/Users/demo/app",
                "message": { "role": "user", "content": "Inspect backend" }
            }),
            json!({
                "type": "assistant",
                "uuid": "a-main",
                "sessionId": "sess-main",
                "message": {
                    "id": "msg_main",
                    "role": "assistant",
                    "content": [{
                        "type": "tool_use",
                        "id": "toolu_agent_1",
                        "name": "Agent",
                        "input": {
                            "name": "Backend Scout",
                            "subagent_type": "Explore",
                            "model": "claude-sonnet-4-6",
                            "prompt": "Find all API handlers"
                        }
                    }]
                }
            }),
            json!({
                "type": "user",
                "uuid": "u-res",
                "sessionId": "sess-main",
                "toolUseResult": { "status": "completed", "agentId": "abc1234" },
                "message": {
                    "role": "user",
                    "content": [{
                        "type": "tool_result",
                        "tool_use_id": "toolu_agent_1",
                        "content": "Found 3 handlers"
                    }]
                }
            }),
        ];
        fs::write(
            &parent_path,
            parent_lines
                .iter()
                .map(|v| serde_json::to_string(v).unwrap())
                .collect::<Vec<_>>()
                .join("\n")
                + "\n",
        )
        .unwrap();

        let subagents_dir = project_dir.join("sess-main").join("subagents");
        fs::create_dir_all(&subagents_dir).unwrap();
        let sub_lines = [
            json!({
                "type": "user",
                "isSidechain": true,
                "agentId": "abc1234",
                "timestamp": "2026-12-15T10:00:00.000Z",
                "message": { "role": "user", "content": "Find all API handlers" }
            }),
            json!({
                "type": "assistant",
                "isSidechain": true,
                "agentId": "abc1234",
                "timestamp": "2026-12-15T10:00:12.500Z",
                "message": {
                    "id": "msg_sub_1",
                    "model": "claude-sonnet-4-6",
                    "role": "assistant",
                    "content": [{ "type": "text", "text": "Here are the handlers." }]
                }
            }),
        ];
        fs::write(
            subagents_dir.join("agent-abc1234.jsonl"),
            sub_lines
                .iter()
                .map(|v| serde_json::to_string(v).unwrap())
                .collect::<Vec<_>>()
                .join("\n")
                + "\n",
        )
        .unwrap();

        let listed = list_claude_subagents(&dir, "sess-main").unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, "abc1234");
        assert_eq!(listed[0].name, "Backend Scout");
        assert_eq!(listed[0].role.as_deref(), Some("Explore"));
        assert_eq!(listed[0].tool_use_id.as_deref(), Some("toolu_agent_1"));
        assert_eq!(listed[0].status, "completed");

        let loaded = load_claude_subagent(&dir, "sess-main", "abc1234").unwrap();
        assert_eq!(loaded.protocol, "claude");
        assert_eq!(loaded.claude_lines.len(), 2);
        assert!(loaded.claude_lines[0].get("isSidechain").is_none());
        assert_eq!(loaded.duration_ms, Some(12500));

        assert!(load_claude_subagent(&dir, "sess-main", "../escape").is_err());
        assert!(load_claude_subagent(&dir, "../sess-main", "abc1234").is_err());

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn tail_limit_counts_only_visible_records_and_preserves_first_metadata() {
        let dir = temp_projects_dir("tail-limit");
        let path = dir.join("history.jsonl");
        let mut data = String::from("{\"session\\u0049d\":\"first\"}\n{\"cwd\":\"/project\"}\n");
        for i in 0..MAX_LOADED_LINES {
            data.push_str(&format!("{{\"type\":\"user\",\"uuid\":{i}}}\n"));
        }
        data.push_str("{\"type\":\"assistant\",\"isSidechain\":true}\n{\"type\":\"user\",\"isMeta\":true}\n");
        fs::write(&path, &data).unwrap();
        let exact = load_session(&dir, &path).unwrap();
        assert!(!exact.truncated);
        assert_eq!(exact.lines.len(), MAX_LOADED_LINES);
        data.push_str(r#"{"type":"system","subtype":"compact_boundary","sessionId":"later","cwd":"/other"}"#);
        fs::write(&path, data).unwrap();
        let loaded = load_session(&dir, &path).unwrap();
        assert!(loaded.truncated);
        assert_eq!(loaded.session_id, "first");
        assert_eq!(loaded.cwd, "/project");
        assert_eq!(loaded.lines.len(), MAX_LOADED_LINES);
        assert_eq!(loaded.lines[..MAX_LOADED_LINES - 1], exact.lines[1..]);
        assert_eq!(loaded.lines.last().unwrap()["subtype"], "compact_boundary");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn tail_handles_split_utf8_long_lines_bad_records_and_missing_newline() {
        let dir = temp_projects_dir("tail-split");
        let path = dir.join("history.jsonl");
        let first = json!({"type":"user", "sessionId":"first", "text":"提问"});
        let last = json!({"type":"assistant", "cwd":"/project", "text":"回答"});
        let data = format!("{first}\r\nbroken\n\n{last}");
        fs::write(&path, &data).unwrap();
        for chunk in 1..=data.len() {
            let mut file = File::open(&path).unwrap();
            let loaded = load_session_from_file(&mut file, "fallback", chunk, 1).unwrap();
            assert!(loaded.truncated);
            assert_eq!(loaded.session_id, "first");
            assert_eq!(loaded.cwd, "/project");
            assert_eq!(loaded.lines, [last.clone()]);
        }
        let hidden = json!({"type":"progress", "text":"x".repeat(TAIL_BYTES as usize * 2)});
        fs::write(&path, format!("{first}\n{hidden}\n{last}")).unwrap();
        let loaded = load_session(&dir, &path).unwrap();
        assert!(!loaded.truncated);
        assert_eq!(loaded.lines, [first, last]);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn real_user_prompt_skips_synthetic_image_anchors() {
        let image_only = json!({
            "type": "user",
            "message": {
                "role": "user",
                "content": [
                    { "type": "text", "text": "[图片 1]" },
                    { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": "AAA" } },
                    { "type": "text", "text": "[图片 2]" },
                    { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": "BBB" } }
                ]
            }
        });
        assert_eq!(real_user_prompt(&image_only), None);

        let with_text = json!({
            "type": "user",
            "message": {
                "role": "user",
                "content": [
                    { "type": "text", "text": "[图片 1]" },
                    { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": "AAA" } },
                    { "type": "text", "text": "看看这两张图" },
                    { "type": "text", "text": "[图片 2]" },
                    { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": "BBB" } }
                ]
            }
        });
        assert_eq!(real_user_prompt(&with_text).as_deref(), Some("看看这两张图"));
    }
}
