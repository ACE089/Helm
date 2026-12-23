use std::collections::{BTreeMap, HashSet, VecDeque};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use crate::protocol::{LoadedSubagentSession, SubagentSummary};

const MAX_TRANSCRIPT_BYTES: u64 = 2 * 1024 * 1024;
const MAX_STATUS_TRANSCRIPT_BYTES: u64 = 64 * 1024;
const MAX_BOARD_BYTES: u64 = 1024 * 1024;
const MAX_TEXT_BYTES: usize = 32 * 1024;
const MAX_UPDATES: usize = 800;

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
    } else if value.contains("running") || value.contains("alive") {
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
        .and_then(|role| {
            let (_, tail) = role.rsplit_once('(')?;
            tail.strip_suffix(')').map(str::trim)
        })
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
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

fn latest_planner_wait(path: Option<&Path>) -> bool {
    let Some(path) = path else {
        return false;
    };
    read_tail_lines(path, MAX_STATUS_TRANSCRIPT_BYTES)
        .into_iter()
        .rev()
        .find(|record| {
            let kind = record
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or_default();
            !is_internal_type(kind) && kind != "GENERIC"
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

fn modified_at_ms(path: Option<&Path>) -> Option<u64> {
    let modified = fs::metadata(path?).ok()?.modified().ok()?;
    let millis = modified
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis();
    u64::try_from(millis).ok()
}

fn summary_for(
    root: &Path,
    id: &str,
    name: Option<&str>,
    member: Option<&Value>,
    metadata: Option<&Value>,
) -> SubagentSummary {
    let metadata = metadata.unwrap_or(&Value::Null);
    let descriptor_role = descriptor_text(metadata, "typeName");
    let name = name
        .map(str::to_owned)
        .or_else(|| descriptor_name(metadata))
        .or_else(|| descriptor_role.map(str::to_owned))
        .unwrap_or_else(|| "子智能体".to_owned());
    let log = session_transcript(root, id);
    let mut status = member_status(member, Some(metadata));
    if status == "running" && latest_planner_wait(log.as_deref()) {
        status = "waiting";
    }
    let updated_at_ms = modified_at_ms(log.as_deref());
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
        model: member
            .and_then(|value| value.get("model"))
            .and_then(Value::as_str)
            .or_else(|| metadata.get("model").and_then(Value::as_str))
            .map(str::to_owned),
        effort: None,
        status: status.to_owned(),
        created_at_ms: None,
        updated_at_ms,
        prompt: None,
        inspectable: log.is_some(),
    }
}

struct Membership {
    members: BTreeMap<String, (String, Value)>,
    metadata: BTreeMap<String, Value>,
}

impl Membership {
    fn summary(&self, root: &Path, id: &str) -> Option<SubagentSummary> {
        let member = self.members.get(id);
        let metadata = self.metadata.get(id);
        if member.is_none() && metadata.is_none() {
            return None;
        }
        Some(summary_for(
            root,
            id,
            member.map(|(name, _)| name.as_str()),
            member.map(|(_, value)| value),
            metadata,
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
    ids.into_iter()
        .filter_map(|id| membership.summary(root, &id))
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

fn transcript_updates(path: &Path) -> Vec<Value> {
    let records = read_tail_lines(path, MAX_TRANSCRIPT_BYTES);
    let mut updates = VecDeque::new();
    let mut pending = VecDeque::<String>::new();
    for record in &records {
        let kind = record
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if is_internal_type(kind) {
            continue;
        }
        match kind {
            "USER_INPUT" => {
                pending.clear();
                if let Some(text) = record_text(record) {
                    push_update(
                        &mut updates,
                        json!({
                            "sessionUpdate": "user_message_chunk",
                            "content": { "type": "text", "text": capped_string(text, MAX_TEXT_BYTES) },
                        }),
                    );
                }
            }
            "PLANNER_RESPONSE" => {
                pending.clear();
                if let Some(text) = record_text(record).filter(|text| !text.is_empty()) {
                    push_update(
                        &mut updates,
                        json!({
                            "sessionUpdate": "agent_message_chunk",
                            "content": { "type": "text", "text": capped_string(text, MAX_TEXT_BYTES) },
                        }),
                    );
                }
                let Some(step) = record.get("step_index").and_then(Value::as_u64) else {
                    continue;
                };
                if let Some(tool_calls) = record.get("tool_calls").and_then(Value::as_array) {
                    for (index, call) in tool_calls.iter().enumerate() {
                        let Some(name) = call
                            .get("name")
                            .and_then(Value::as_str)
                            .filter(|name| !name.trim().is_empty())
                        else {
                            continue;
                        };
                        let name = capped_string(name.trim(), 128);
                        let id = format!("swarm-{step}-{index}");
                        push_update(
                            &mut updates,
                            json!({
                                "sessionUpdate": "tool_call",
                                "toolCallId": id,
                                "name": name.clone(),
                                "title": name,
                                "status": "in_progress",
                            }),
                        );
                        pending.push_back(id);
                    }
                }
            }
            "GENERIC" => {
                let Some(id) = pending.pop_front() else {
                    continue;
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
                    &mut updates,
                    json!({
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": id,
                        "status": status,
                        "rawOutput": capped_string(output, MAX_TEXT_BYTES),
                    }),
                );
            }
            _ => {}
        }
    }
    updates.into_iter().collect()
}

pub fn load(root: &Path, parent: &str, child: &str) -> Option<LoadedSubagentSession> {
    if !is_uuid(child) {
        return None;
    }
    let membership = read_membership(root, parent)?;
    let summary = membership.summary(root, child)?;
    let log = session_transcript(root, child)?;
    Some(LoadedSubagentSession {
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
        updates: transcript_updates(&log),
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
}
