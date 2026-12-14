use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::history;

pub(crate) const MAX_SESSIONS: usize = 300;
const MAX_MATCHES: usize = 24;
const MAX_SESSION_MATCHES: usize = 3;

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
    pub covered: Vec<String>,
    pub unavailable: Vec<String>,
}

impl ResultSet {
    pub fn collect(&mut self, id: String, covered: bool, mut matches: Vec<Match>) {
        if covered {
            self.covered.push(id);
        } else {
            self.unavailable.push(id);
        }
        self.matches.append(&mut matches);
        self.matches.truncate(MAX_MATCHES);
    }

    pub fn merge(&mut self, mut other: Self) {
        self.covered.append(&mut other.covered);
        self.unavailable.append(&mut other.unavailable);
        self.matches.append(&mut other.matches);
        self.matches.truncate(MAX_MATCHES);
    }
}

pub(crate) struct Matcher {
    query: String,
    terms: Vec<String>,
    session_id: String,
    matched: Vec<(bool, Match)>,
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
        }
    }

    pub fn add(
        &mut self,
        role: &'static str,
        text: &str,
        timestamp: Option<String>,
        turn_id: Option<String>,
        turn_index: Option<usize>,
    ) {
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
        let mut snippet: String = chars.by_ref().take(220).collect();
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

    pub fn finish(self) -> Vec<Match> {
        self.matched.into_iter().map(|(_, hit)| hit).collect()
    }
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
    let mut results = ResultSet::default();
    for target in targets {
        let mut matcher = Matcher::new(query, &target.session_id);
        let covered = history::search_claude_history(
            root,
            target.path.as_deref().map(Path::new),
            target.native_id.as_deref(),
            &mut matcher,
        );
        results.collect(target.session_id, covered, matcher.finish());
    }
    results
}

pub(crate) fn codex_turn(matcher: &mut Matcher, turn: &Value, index: usize) {
    let turn_id = turn["id"].as_str().map(str::to_owned);
    // Codex supplies a Unix timestamp in seconds, Claude supplies an ISO string.
    let timestamp = turn["startedAt"].as_i64().map(|time| time.to_string());
    for item in turn["items"].as_array().into_iter().flatten() {
        match item["type"].as_str() {
            Some("userMessage") => {
                let mut texts = item["content"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|block| block["type"] == "text")
                    .filter_map(|block| block["text"].as_str());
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
                            Some(index),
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
                        Some(index),
                    );
                }
            }
            _ => {}
        }
    }
}
