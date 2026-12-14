use std::fs::{self, File};
use std::io::{BufRead, BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{json, Value};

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

fn is_task_notification(record: &Value) -> bool {
    match record.get("type").and_then(Value::as_str) {
        Some("user") => {
            record.pointer("/origin/kind").and_then(Value::as_str) == Some("task-notification")
        }
        Some("system") => record.get("subtype").and_then(Value::as_str) == Some("task_notification"),
        _ => false,
    }
}

fn real_user_prompt(record: &Value) -> Option<String> {
    if record.get("type").and_then(Value::as_str) != Some("user")
        || record.get("isMeta").and_then(Value::as_bool) == Some(true)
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
            .filter(|block| block.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|block| block.get("text").and_then(Value::as_str))
            .map(str::trim)
            .find(|t| !t.is_empty() && !t.starts_with('<') && !is_interrupted_marker(t))?
            .to_string(),
        _ => return None,
    };
    let text = text.trim().to_string();
    (!text.is_empty() && !text.starts_with('<') && !is_interrupted_marker(&text)).then_some(text)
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

pub fn load_session(projects_root: &Path, path: &Path) -> Result<LoadedSession, String> {
    let root = fs::canonicalize(projects_root).map_err(|e| e.to_string())?;
    let target = fs::canonicalize(path).map_err(|e| e.to_string())?;
    if !target.starts_with(&root) {
        return Err("会话文件不在 Claude 项目目录内".to_string());
    }
    let file = File::open(&target).map_err(|e| e.to_string())?;
    let mut session_id = None;
    let mut cwd = None;
    let mut lines: Vec<Value> = Vec::new();
    for line in BufReader::new(file).lines().map_while(Result::ok) {
        let Ok(record) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if session_id.is_none() {
            session_id = record.get("sessionId").and_then(Value::as_str).map(String::from);
        }
        if cwd.is_none() {
            cwd = record.get("cwd").and_then(Value::as_str).map(String::from);
        }
        let kind = record.get("type").and_then(Value::as_str);
        let is_chat = matches!(kind, Some("user") | Some("assistant"));
        let sidechain = record.get("isSidechain").and_then(Value::as_bool) == Some(true);
        let meta = record.get("isMeta").and_then(Value::as_bool) == Some(true);
        if !sidechain && (is_task_notification(&record) || (is_chat && !meta)) {
            lines.push(record);
        }
    }
    let truncated = lines.len() > MAX_LOADED_LINES;
    if truncated {
        lines.drain(..lines.len() - MAX_LOADED_LINES);
    }
    let session_id = session_id.unwrap_or_else(|| {
        target
            .file_stem()
            .map(|stem| stem.to_string_lossy().into_owned())
            .unwrap_or_default()
    });
    Ok(LoadedSession {
        session_id,
        cwd: cwd.unwrap_or_default(),
        truncated,
        lines,
    })
}

pub(crate) fn search_claude_history(
    projects_root: &Path, path: Option<&Path>, native_id: Option<&str>, matcher: &mut crate::router::search::Matcher,
) -> bool {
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
    let mut line = Vec::new();
    let mut index = None;
    let mut turn_id = None;
    loop {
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
        if record["isMeta"] == true || record["isSidechain"] == true || is_task_notification(&record) {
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
        let text = if let Some(text) = content.as_str() { text.to_owned() } else {
            content.as_array().into_iter().flatten().filter(|block| block["type"] == "text")
                .filter_map(|block| block["text"].as_str()).filter(|text| !is_hidden_prompt_prefix(text.trim()))
                .collect::<Vec<_>>().join("\n")
        };
        matcher.add(role, &text, record["timestamp"].as_str().map(str::to_owned), turn_id.clone(), index);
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
        || record.get("isMeta").and_then(Value::as_bool) == Some(true)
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
        || record.get("isMeta").and_then(Value::as_bool) == Some(true)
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
        assert_eq!(titled.cwd, "/Users/demo/app");
        assert_eq!(titled.project_name, "app");
    }

    #[test]
    fn falls_back_to_ai_title_then_first_prompt() {
        let sessions = list_sessions(&fixture_root());
        let ai = sessions.iter().find(|s| s.id == "ai-titled").unwrap();
        assert_eq!(ai.title, "Fix login redirect");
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
    fn rewind_session_handles_first_turn_later_turn_and_turn_index_fallback() {
        let dir = temp_projects_dir("rewind");
        write_sample_session(&dir, "orig");

        // Rewinding to the first visible user turn yields None (nothing visible remains before it)
        let first = rewind_session(&dir, "orig", Some("u1"), Some(0)).unwrap();
        assert_eq!(
            first,
            RewoundSession {
                session_id: None,
                path: None,
            }
        );

        // Rewinding via user_turn_index fallback (turn 1 == u2, skipping tool_result tr1)
        let second = rewind_session(&dir, "orig", Some("missing-uuid"), Some(1)).unwrap();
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
        assert!(rewind_session(&dir, "../orig", None, Some(0)).is_err());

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
        let rewound = rewind_session(&dir, "interrupted-sess", Some("missing-uuid"), Some(1)).unwrap();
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
}
