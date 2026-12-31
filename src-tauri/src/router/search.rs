use std::path::Path;
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::history;

static SEARCH_JOBS: OnceLock<Mutex<HashMap<String, tokio::sync::watch::Sender<bool>>>> = OnceLock::new();

fn search_jobs() -> &'static Mutex<HashMap<String, tokio::sync::watch::Sender<bool>>> {
    SEARCH_JOBS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn valid_request_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 128 && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

pub(crate) struct SearchJob {
    id: String,
    cancelled: tokio::sync::watch::Receiver<bool>,
}

impl SearchJob {
    pub fn begin(id: String) -> Result<Self, &'static str> {
        if !valid_request_id(&id) { return Err("Invalid search request ID"); }
        let mut jobs = search_jobs().lock().unwrap();
        let sender = jobs.entry(id.clone()).or_insert_with(|| tokio::sync::watch::channel(false).0);
        Ok(Self { id, cancelled: sender.subscribe() })
    }

    pub async fn cancelled(&mut self) {
        while !*self.cancelled.borrow_and_update() {
            if self.cancelled.changed().await.is_err() { break; }
        }
    }

    pub fn cancel_token(&self) -> tokio::sync::watch::Receiver<bool> {
        self.cancelled.clone()
    }

    pub async fn run<T>(&mut self, work: impl std::future::Future<Output = T>) -> Option<T> {
        tokio::select! {
            biased;
            _ = self.cancelled() => None,
            result = work => Some(result),
        }
    }
}

impl Drop for SearchJob {
    fn drop(&mut self) { search_jobs().lock().unwrap().remove(&self.id); }
}

pub(crate) fn cancel_search(id: String) -> Result<(), &'static str> {
    if !valid_request_id(&id) { return Err("Invalid search request ID"); }
    let mut jobs = search_jobs().lock().unwrap();
    // A cancellation may arrive before its invocation is polled. Retain a
    // bounded tombstone so that request can never start a stale reader.
    if jobs.len() >= 128 { jobs.retain(|_, sender| !*sender.borrow()); }
    let sender = jobs.entry(id.clone()).or_insert_with(|| tokio::sync::watch::channel(false).0);
    sender.send_replace(true);
    let sender = sender.clone();
    drop(jobs);
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(5)).await;
        let mut jobs = search_jobs().lock().unwrap();
        if jobs.get(&id).is_some_and(|current| current.same_channel(&sender)) {
            jobs.remove(&id);
        }
    });
    Ok(())
}

pub(crate) const MAX_SESSIONS: usize = 300;
pub(crate) const MAX_RECENT_SESSIONS: usize = 8;
const MAX_MATCHES: usize = MAX_RECENT_SESSIONS * MAX_SESSION_MATCHES;
const MAX_SESSION_MATCHES: usize = 3;
const SNIPPET_CHARS: usize = 220;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Target {
    pub session_id: String,
    pub harness: String,
    pub native_id: Option<String>,
    pub path: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Match {
    session_id: String,
    snippet: String,
    role: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    timestamp: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    turn_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    turn_index: Option<usize>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ResultSet {
    matches: Vec<Match>,
    #[serde(skip)]
    limit: Option<usize>,
    pub covered: Vec<String>,
    pub unavailable: Vec<String>,
}

impl ResultSet {
    pub fn full_text() -> Self {
        Self { limit: Some(MAX_SESSIONS * MAX_SESSION_MATCHES), ..Self::default() }
    }

    pub fn collect(&mut self, id: String, covered: bool, mut matches: Vec<Match>) {
        if covered {
            self.covered.push(id);
        } else {
            self.unavailable.push(id);
        }
        self.matches.append(&mut matches);
        self.matches.truncate(self.limit.unwrap_or(MAX_MATCHES));
    }

    pub fn merge(&mut self, mut other: Self) {
        self.covered.append(&mut other.covered);
        self.unavailable.append(&mut other.unavailable);
        self.matches.append(&mut other.matches);
        self.matches.truncate(self.limit.unwrap_or(MAX_MATCHES));
    }
}

pub(crate) struct Matcher {
    query: String,
    terms: Vec<String>,
    session_id: String,
    matched: Vec<(bool, Match)>,
    recent: Option<RecentOrder>,
}

#[derive(Clone, Copy)]
pub(crate) enum RecentOrder {
    OldestFirst,
    NewestFirst,
}

impl Matcher {
    pub fn new(query: &str, session_id: &str) -> Self {
        let query = query
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .to_lowercase();
        let terms = query.split_whitespace().map(str::to_owned).collect();
        Self {
            query,
            terms,
            session_id: session_id.to_owned(),
            matched: Vec::new(),
            recent: None,
        }
    }

    pub fn recent(session_id: &str, order: RecentOrder) -> Self {
        Self { recent: Some(order), ..Self::new("", session_id) }
    }

    pub fn has_recent_context(&self) -> bool {
        self.matched.len() == MAX_SESSION_MATCHES
            && self.matched.iter().any(|(_, hit)| hit.role == "user")
            && self.matched.iter().any(|(_, hit)| hit.role == "assistant")
    }

    pub fn is_recent(&self) -> bool {
        self.recent.is_some()
    }

    pub fn clear_recent_context(&mut self) {
        self.matched.clear();
    }

    pub fn add(
        &mut self,
        role: &'static str,
        text: &str,
        timestamp: Option<String>,
        turn_id: Option<String>,
        turn_index: Option<usize>,
    ) {
        if let Some(order) = self.recent {
            if let Some(snippet) = recent_snippet(text) {
                let hit = Match {
                    session_id: self.session_id.clone(), snippet, role, timestamp, turn_id, turn_index,
                };
                self.add_recent(hit, order);
            }
            return;
        }
        if self.query.is_empty() || text.trim().starts_with("<system-reminder>") {
            return;
        }
        let text = text
            .lines()
            .filter(|line| !looks_sensitive(line))
            .collect::<Vec<_>>()
            .join(" ");
        let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
        let lower = text.to_lowercase();
        let exact = lower.find(&self.query);
        let start = exact.or_else(|| {
            self.terms
                .iter()
                .all(|term| lower.contains(term))
                .then(|| lower.find(&self.terms[0]))
                .flatten()
        });
        let Some(start) = start else {
            return;
        };
        let prefix = lower
            .get(..start)
            .map_or(0, |prefix| prefix.chars().count());
        let start = prefix.saturating_sub(65);
        let mut chars = text.chars().skip(start);
        let mut snippet: String = chars.by_ref().take(SNIPPET_CHARS).collect();
        if start != 0 {
            snippet.insert(0, '…');
        }
        if chars.next().is_some() {
            snippet.push('…');
        }
        if self
            .matched
            .iter()
            .any(|(_, existing)| existing.snippet == snippet)
        {
            return;
        }
        let hit = Match {
            session_id: self.session_id.clone(),
            snippet,
            role,
            timestamp,
            turn_id,
            turn_index,
        };
        self.matched.insert(0, (exact.is_some(), hit));
        self.matched.sort_by_key(|(exact, _)| !exact);
        self.matched.truncate(MAX_SESSION_MATCHES);
    }

    fn add_recent(&mut self, hit: Match, order: RecentOrder) {
        if let Some(duplicate) = self.matched.iter().position(|(_, previous)| {
            previous.role == hit.role && previous.snippet == hit.snippet
        }) {
            if matches!(order, RecentOrder::NewestFirst) { return; }
            self.matched.remove(duplicate);
        }
        match order {
            RecentOrder::OldestFirst => self.matched.insert(0, (true, hit)),
            RecentOrder::NewestFirst => self.matched.push((true, hit)),
        }
        if self.matched.len() > MAX_SESSION_MATCHES {
            // Preserve the latest request and reply even when one role has many messages.
            let (last, recent) = self.matched.split_last().unwrap();
            if recent.iter().all(|(_, hit)| hit.role != last.1.role) {
                self.matched.remove(MAX_SESSION_MATCHES - 1);
            } else {
                self.matched.truncate(MAX_SESSION_MATCHES);
            }
        }
    }

    pub fn finish(self) -> Vec<Match> {
        self.matched.into_iter().map(|(_, hit)| hit).collect()
    }
}

fn recent_snippet(text: &str) -> Option<String> {
    let mut hidden_until = None;
    let mut snippet = String::new();
    for line in text.lines().map(str::trim) {
        if let Some(end) = hidden_until {
            if line.contains(end) { hidden_until = None; }
            continue;
        }
        if let Some((_, end)) = [
            ("<system-reminder", "</system-reminder>"),
            ("<environment_context", "</environment_context>"),
            ("<user_instructions", "</user_instructions>"),
            ("<task-notification", "</task-notification>"),
            ("<local-command", "</local-command"),
            ("<command-", "</command-"),
            ("<shell_command", "</shell_command>"),
            ("<send_user_message_question_reply", "</send_user_message_question_reply>"),
            ("-----BEGIN ", "-----END "),
        ].into_iter().find(|(start, _)| line.contains(start)) {
            if !line.contains(end) { hidden_until = Some(end); }
            continue;
        }
        if let Some(fence) = ["```", "~~~"].into_iter().find(|fence| line.starts_with(fence)) {
            if !line[3..].contains(fence) { hidden_until = Some(fence); }
            continue;
        }
        if line.starts_with("# AGENTS.md instructions")
            || line.starts_with("This session is being continued from a previous conversation") {
            break;
        }
        if looks_sensitive(line) || (line.contains("://") && line.contains('@')) {
            continue;
        }
        for word in line.split_whitespace() {
            if !snippet.is_empty() { snippet.push(' '); }
            snippet.push_str(word);
            if let Some((index, _)) = snippet.char_indices().nth(SNIPPET_CHARS) {
                snippet.truncate(index);
                snippet.push('…');
                return Some(snippet);
            }
        }
    }
    (!snippet.is_empty()).then_some(snippet)
}

fn looks_sensitive(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    if [
        "-----begin ",
        "authorization:",
        "bearer ",
        "sk-",
        "ghp_",
        "github_pat_",
        "akia",
        "xoxb-",
        "eyjhb",
        "session_token",
        "access_token",
        "refresh_token",
    ]
    .iter()
    .any(|marker| lower.contains(marker))
    {
        return true;
    }
    [
        "password", "secret", "api_key", "apikey", "api-key", "token",
    ]
    .iter()
    .any(|marker| {
        lower.split_once(marker).is_some_and(|(_, after)| {
            after
                .trim_start_matches([' ', '\'', '"'])
                .starts_with([':', '='])
        })
    })
}

pub(crate) fn claude(root: &Path, query: &str, targets: Vec<Target>) -> ResultSet {
    claude_matches(root, targets, false, None, |id| Matcher::new(query, id))
}

pub(crate) fn claude_full_text(
    root: &Path,
    query: &str,
    targets: Vec<Target>,
    cancelled: Option<&tokio::sync::watch::Receiver<bool>>,
) -> ResultSet {
    claude_matches(root, targets, true, cancelled, |id| Matcher::new(query, id))
}

pub(crate) fn recent_claude(root: &Path, targets: Vec<Target>) -> ResultSet {
    claude_matches(root, targets, false, None, |id| Matcher::recent(id, RecentOrder::OldestFirst))
}

fn claude_matches(
    root: &Path,
    targets: Vec<Target>,
    full_text: bool,
    cancelled: Option<&tokio::sync::watch::Receiver<bool>>,
    matcher: impl Fn(&str) -> Matcher,
) -> ResultSet {
    let mut results = if full_text { ResultSet::full_text() } else { ResultSet::default() };
    for target in targets {
        if cancelled.is_some_and(|flag| *flag.borrow()) {
            break;
        }
        let mut matcher = matcher(&target.session_id);
        let covered = history::search_claude_history(
            root,
            target.path.as_deref().map(Path::new),
            target.native_id.as_deref(),
            &mut matcher,
            cancelled,
        );
        if cancelled.is_some_and(|flag| *flag.borrow()) {
            break;
        }
        results.collect(target.session_id, covered, matcher.finish());
    }
    results
}

pub(crate) fn codex_turn(matcher: &mut Matcher, turn: &Value, index: Option<usize>) {
    let turn_id = turn["id"].as_str().map(str::to_owned);
    // Codex supplies a Unix timestamp in seconds, Claude supplies an ISO string.
    let timestamp = turn["startedAt"].as_i64().map(|time| time.to_string());
    let mut items = turn["items"].as_array().into_iter().flatten();
    while let Some(item) = if matcher.is_recent() { items.next_back() } else { items.next() } {
        match item["type"].as_str() {
            Some("userMessage") => {
                let blocks = item["content"].as_array().map(Vec::as_slice).unwrap_or(&[]);
                let mut texts = blocks
                    .iter()
                    .enumerate()
                    .filter(|(idx, block)| {
                        block["type"] == "text"
                            && !crate::protocol::is_image_anchor_block_at(blocks, *idx)
                    })
                    .filter_map(|(_, block)| block["text"].as_str());
                if let Some(text) = texts.next() {
                    if !text
                        .trim_start()
                        .starts_with("<send_user_message_question_reply>")
                    {
                        matcher.add(
                            "user",
                            &std::iter::once(text)
                                .chain(texts)
                                .collect::<Vec<_>>()
                                .join("\n"),
                            timestamp.clone(),
                            turn_id.clone(),
                            index,
                        );
                    }
                }
            }
            Some("agentMessage") if item["phase"] != "commentary" => {
                if let Some(text) = item["text"].as_str() {
                    matcher.add(
                        "assistant",
                        text,
                        timestamp.clone(),
                        turn_id.clone(),
                        index,
                    );
                }
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn cancellation_before_registration_is_seen_and_completed_jobs_are_removed() {
        let id = history::new_uuid_v4();
        cancel_search(id.clone()).unwrap();
        let mut job = SearchJob::begin(id.clone()).unwrap();
        assert_eq!(job.run(async { true }).await, None);
        drop(job);
        assert!(!search_jobs().lock().unwrap().contains_key(&id));
        assert!(SearchJob::begin("invalid/id".into()).is_err());
    }

    #[test]
    fn full_text_preserves_more_than_router_result_limit() {
        let collect = |result: &mut ResultSet| {
            for index in 0..40 {
                let id = index.to_string();
                let mut matcher = Matcher::new("needle", &id);
                matcher.add("user", "context needle", None, None, Some(index));
                result.collect(id, true, matcher.finish());
            }
        };
        let mut router = ResultSet::default();
        let mut full_text = ResultSet::full_text();
        collect(&mut router);
        collect(&mut full_text);
        assert_eq!(router.matches.len(), MAX_MATCHES);
        assert_eq!(full_text.matches.len(), 40);
        let serialized = serde_json::to_value(full_text).unwrap();
        assert!(serialized.get("limit").is_none());
    }

    #[test]
    fn claude_full_text_preserves_over_router_limit_and_stops_when_cancelled() {
        let root = std::env::temp_dir().join(history::new_uuid_v4());
        let project = root.join("example");
        std::fs::create_dir_all(&project).unwrap();
        let mut targets = Vec::new();
        for index in 0..30 {
            let native_id = format!("session-{index}");
            let path = project.join(format!("{native_id}.jsonl"));
            let line = json!({"type":"user","message":{"content":format!("needle in session {index}")}}).to_string();
            std::fs::write(&path, format!("{line}\n")).unwrap();
            targets.push(Target {
                session_id: index.to_string(),
                harness: "claude".into(),
                native_id: Some(native_id),
                path: Some(path.to_string_lossy().into_owned()),
            });
        }
        let result = claude_full_text(&root, "needle", targets, None);
        assert_eq!(result.matches.len(), 30);
        assert_eq!(result.covered.len(), 30);

        let (tx, rx) = tokio::sync::watch::channel(true);
        let cancelled_targets = vec![Target {
            session_id: "0".into(),
            harness: "claude".into(),
            native_id: Some("session-0".into()),
            path: Some(project.join("session-0.jsonl").to_string_lossy().into_owned()),
        }];
        let aborted = claude_full_text(&root, "needle", cancelled_targets, Some(&rx));
        drop(tx);
        std::fs::remove_dir_all(&root).unwrap();
        assert!(aborted.matches.is_empty());
        assert!(aborted.covered.is_empty());
    }

    #[test]
    fn recent_claude_preserves_latest_intent_beyond_the_tail() {
        let root = std::env::temp_dir().join(history::new_uuid_v4());
        let project = root.join("example");
        std::fs::create_dir_all(&project).unwrap();
        let path = project.join("session.jsonl");
        let records = [
            json!({"type":"user","message":{"content":"Old request"}}),
            json!({"type":"user","message":{"content":"修复搜索分页"}}),
            json!({"type":"assistant","message":{"content":[{"type":"tool_use","text":"x".repeat(300_000)}]}}),
            json!({"type":"assistant","message":{"content":"旧的进展"}}),
            json!({"type":"assistant","message":{"content":"已定位问题"}}),
            json!({"type":"assistant","message":{"content":[
                {"type":"text","text":"分页已修复\npassword=protected-example"},
                {"type":"thinking","thinking":"Hidden thought"},
            ]}}),
            json!({"type":"user","message":{"content":"<task-notification>Hidden status</task-notification>"}}),
        ];
        let jsonl = records.iter().map(Value::to_string).collect::<Vec<_>>().join("\n");
        std::fs::write(&path, jsonl).unwrap();
        let target = |native_id: &str| Target {
            session_id: native_id.into(), harness: "claude".into(),
            native_id: Some(native_id.into()), path: Some(path.to_string_lossy().into_owned()),
        };
        let result = recent_claude(&root, vec![target("session"), target("mismatch")]);
        std::fs::remove_dir_all(&root).unwrap();
        assert_eq!(result.covered, ["session"]);
        assert_eq!(result.unavailable, ["mismatch"]);
        let excerpts: Vec<_> = result.matches.iter().map(|hit| (hit.role, hit.snippet.as_str())).collect();
        assert_eq!(excerpts, [
            ("assistant", "分页已修复"),
            ("assistant", "已定位问题"),
            ("user", "修复搜索分页"),
        ]);
    }

    #[test]
    fn recent_codex_turn_excludes_internal_items_and_returns_latest_visible_text() {
        let mut recent = Matcher::recent("saved", RecentOrder::NewestFirst);
        codex_turn(&mut recent, &json!({"id":"newer","items":[
            {"type":"userMessage","content":[{"type":"text","text":"Fix pagination\n<environment_context>\nHidden context\n</environment_context>"}]},
            {"type":"reasoning","text":"Hidden reasoning"},
            {"type":"agentMessage","phase":"commentary","text":"Intermediate update"},
            {"type":"userMessage","content":[{"type":"text","text":"<send_user_message_question_reply>Hidden reply</send_user_message_question_reply>"}]},
            {"type":"agentMessage","phase":"final_answer","text":"Pagination fixed\n-----BEGIN PRIVATE KEY-----\nHidden key body\n-----END PRIVATE KEY-----"},
        ]}), None);
        codex_turn(&mut recent, &json!({"id":"older","items":[
            {"type":"agentMessage","text":"Prior result"},
        ]}), None);
        assert!(recent.has_recent_context());
        let hits = recent.finish();
        let excerpts: Vec<_> = hits.iter().map(|hit| (hit.role, hit.snippet.as_str())).collect();
        assert_eq!(excerpts, [
            ("assistant", "Pagination fixed"),
            ("user", "Fix pagination"),
            ("assistant", "Prior result"),
        ]);
        assert!(hits.iter().all(|hit| hit.turn_index.is_none()));
    }
}
