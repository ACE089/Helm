//! Headless Rust port of `src/git/commit-message.ts`.
//!
//! Shares the exact prompt template (`src/git/commit-prompt.md`), exclusion globs,
//! water-filling diff budget allocator, scope suggestion heuristic, language
//! detection, and response normalizer so headless `helm-host` workflows generate
//! identical prompts and extract identical commit messages to the Mac frontend.

use std::collections::{BTreeMap, HashMap, HashSet};

use serde::{Deserialize, Serialize};

pub const COMMIT_PROMPT_TEMPLATE: &str = include_str!("../../../../src/git/commit-prompt.md");

pub const DEFAULT_MAX_TOTAL_DIFF_CHARS: usize = 60_000;
pub const DEFAULT_MIN_FILE_DIFF_SHARE: usize = 600;
pub const DEFAULT_MAX_DIFF_FILES: usize =
    DEFAULT_MAX_TOTAL_DIFF_CHARS / DEFAULT_MIN_FILE_DIFF_SHARE;
pub const DEFAULT_MAX_SUMMARY_LINES: usize = 300;

const LONG_CHANGED_LINE_CHARS: usize = 1000;
const OMIT_OVER_BUDGET: &str = "over budget";

pub const DEFAULT_EXCLUDE_GLOBS: &[&str] = &[
    "**/package-lock.json",
    "**/npm-shrinkwrap.json",
    "**/yarn.lock",
    "**/pnpm-lock.yaml",
    "**/bun.lockb",
    "**/Cargo.lock",
    "**/go.sum",
    "**/poetry.lock",
    "**/uv.lock",
    "**/Pipfile.lock",
    "**/Gemfile.lock",
    "**/composer.lock",
    "**/gradle.lockfile",
    "**/*.min.js",
    "**/*.min.css",
    "**/*.map",
    "**/*.snap",
    "**/node_modules/**",
    "**/dist/**",
    "**/vendor/**",
    "**/generated/**",
    "**/__generated__/**",
    "**/*.pb.go",
    "**/*_pb2.py",
    "**/*.generated.*",
];

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitContextInput {
    #[serde(default)]
    pub recent_commits: Vec<String>,
    #[serde(default)]
    pub conventions: Vec<(String, String)>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitFileContext {
    pub path: String,
    #[serde(default)]
    pub old_path: Option<String>,
    /// `"added" | "modified" | "deleted" | "renamed" | "copied" | "untracked" | "conflicted"`
    pub status: String,
    #[serde(default)]
    pub has_staged: bool,
    #[serde(default)]
    pub has_unstaged: bool,
    #[serde(default)]
    pub additions: Option<u64>,
    #[serde(default)]
    pub deletions: Option<u64>,
    #[serde(default)]
    pub diff_snippet: Option<String>,
    #[serde(default)]
    pub is_binary: bool,
    #[serde(default)]
    pub is_truncated: bool,
    #[serde(default)]
    pub omit_reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildCommitPromptInput {
    pub repo_name: String,
    #[serde(default)]
    pub repo_path: Option<String>,
    pub branch: String,
    pub files: Vec<CommitFileContext>,
    #[serde(default)]
    pub context: Option<CommitContextInput>,
    /// `"auto" | "zh" | "en" | "custom"`
    #[serde(default)]
    pub language: Option<String>,
    #[serde(default)]
    pub custom_language: Option<String>,
    #[serde(default)]
    pub ui_language: Option<String>,
    #[serde(default)]
    pub instructions: Option<String>,
    #[serde(default)]
    pub exclude_globs: Option<Vec<String>>,
    #[serde(default)]
    pub max_total_diff_chars: Option<usize>,
    #[serde(default)]
    pub min_file_diff_share: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AllocatedCommitFile {
    pub file: CommitFileContext,
    pub patch: Option<String>,
    pub omit_reason: Option<String>,
}

/// Exact equivalent of JS `globToRegExp(pattern).test(path)`.
/// Supports `**/`, `**`, `*`, `?`, and literal characters.
pub fn glob_matches(pattern: &str, path: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let s: Vec<char> = path.chars().collect();
    let mut memo: HashMap<(usize, usize), bool> = HashMap::new();
    glob_match_rec(&p, 0, &s, 0, &mut memo)
}

fn glob_match_rec(
    p: &[char],
    pi: usize,
    s: &[char],
    si: usize,
    memo: &mut HashMap<(usize, usize), bool>,
) -> bool {
    if let Some(&cached) = memo.get(&(pi, si)) {
        return cached;
    }
    let matched = if pi == p.len() {
        si == s.len()
    } else if pi + 1 < p.len() && p[pi] == '*' && p[pi + 1] == '*' {
        if pi + 2 < p.len() && p[pi + 2] == '/' {
            // `**/` translates to `(?:.*/)?`: matches empty OR any prefix ending at `/`
            if glob_match_rec(p, pi + 3, s, si, memo) {
                true
            } else {
                let mut hit = false;
                for next_si in si..s.len() {
                    if s[next_si] == '/' && glob_match_rec(p, pi + 3, s, next_si + 1, memo) {
                        hit = true;
                        break;
                    }
                }
                hit
            }
        } else {
            // `**` matches `.*`
            let mut hit = false;
            for next_si in si..=s.len() {
                if glob_match_rec(p, pi + 2, s, next_si, memo) {
                    hit = true;
                    break;
                }
            }
            hit
        }
    } else if p[pi] == '*' {
        // `*` matches `[^/]*`
        let mut hit = false;
        let mut next_si = si;
        loop {
            if glob_match_rec(p, pi + 1, s, next_si, memo) {
                hit = true;
                break;
            }
            if next_si >= s.len() || s[next_si] == '/' {
                break;
            }
            next_si += 1;
        }
        hit
    } else if p[pi] == '?' {
        si < s.len() && s[si] != '/' && glob_match_rec(p, pi + 1, s, si + 1, memo)
    } else {
        si < s.len() && p[pi] == s[si] && glob_match_rec(p, pi + 1, s, si + 1, memo)
    };
    memo.insert((pi, si), matched);
    matched
}

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

fn has_long_changed_line(patch: &str) -> bool {
    for line in patch.split('\n') {
        if (line.starts_with('+') || line.starts_with('-'))
            && !line.starts_with("+++")
            && !line.starts_with("---")
            && utf16_len(line).saturating_sub(1) > LONG_CHANGED_LINE_CHARS
        {
            return true;
        }
    }
    false
}

/// First match wins: `binary`, `deleted`, `excluded`, `minified or generated`.
pub fn classify_commit_file(file: &CommitFileContext, exclude_globs: &[String]) -> Option<String> {
    if file.is_binary {
        return Some("binary".to_owned());
    }
    if file.status == "deleted" {
        return Some("deleted".to_owned());
    }
    if exclude_globs.iter().any(|g| glob_matches(g, &file.path)) {
        return Some("excluded".to_owned());
    }
    if let Some(snippet) = &file.diff_snippet {
        let patch = snippet.replace("\r\n", "\n");
        if has_long_changed_line(&patch) {
            return Some("minified or generated".to_owned());
        }
    }
    None
}

pub fn is_test_or_doc_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    let segments: Vec<&str> = lower.split('/').collect();
    let name = segments.last().copied().unwrap_or("");
    if segments.iter().any(|seg| {
        matches!(
            *seg,
            "test" | "tests" | "spec" | "specs" | "__tests__" | "docs" | "doc" | "documentation"
        )
    }) {
        return true;
    }
    if name.contains("test") || name.contains("spec") {
        return true;
    }
    name.ends_with(".md")
        || name.ends_with(".rst")
        || name.ends_with(".adoc")
        || name.ends_with(".txt")
}

pub fn format_unified_file_patch(file: &CommitFileContext, raw_snippet: &str) -> String {
    let normalized = raw_snippet.replace("\r\n", "\n");
    let normalized = normalized.trim();
    if normalized.is_empty() {
        return String::new();
    }
    let body = if file.is_truncated {
        format!("{normalized}\n[... source diff truncated]")
    } else {
        normalized.to_owned()
    };
    if body.starts_with("diff --git ") {
        return body;
    }
    let old_path = file
        .old_path
        .as_deref()
        .filter(|s| !s.is_empty())
        .unwrap_or(&file.path);
    let from_header = if file.status == "added" || file.status == "untracked" {
        "--- /dev/null".to_owned()
    } else {
        format!("--- a/{old_path}")
    };
    let to_header = if file.status == "deleted" {
        "+++ /dev/null".to_owned()
    } else {
        format!("+++ b/{}", file.path)
    };
    format!("diff --git a/{old_path} b/{}\n{from_header}\n{to_header}\n{body}", file.path)
}

fn count_changed_lines(lines: &[&str]) -> usize {
    lines
        .iter()
        .filter(|line| {
            (line.starts_with('+') || line.starts_with('-'))
                && !line.starts_with("+++")
                && !line.starts_with("---")
        })
        .count()
}

/// Cuts a unified patch to at most `share` UTF-16 chars on a line boundary,
/// never inside the file header.
pub fn cut_patch(patch: &str, share: usize) -> Option<String> {
    let normalized = patch.replace("\r\n", "\n");
    if share == 0 {
        return None;
    }
    if utf16_len(&normalized) <= share {
        return Some(normalized);
    }

    let lines: Vec<&str> = normalized.split('\n').collect();
    let mut header_end: Option<usize> = None;
    for (i, line) in lines.iter().enumerate() {
        if line.starts_with("@@") {
            header_end = Some(i + 1);
            break;
        }
    }
    if header_end.is_none() {
        for (i, line) in lines.iter().enumerate() {
            if line.starts_with("+++ ") {
                header_end = Some(i + 1);
                break;
            }
        }
    }
    let header_end = header_end.unwrap_or(1);

    let mut header_len = 0usize;
    for line in lines.iter().take(header_end) {
        header_len += utf16_len(line) + 1;
    }
    if share < header_len {
        return None;
    }

    let mut used = 0usize;
    let mut kept_count = 0usize;
    for (i, line) in lines.iter().enumerate() {
        let cost = utf16_len(line) + 1;
        if i < header_end || used + cost <= share {
            used += cost;
            kept_count = i + 1;
        } else {
            break;
        }
    }
    if kept_count >= lines.len() {
        return Some(normalized);
    }

    let omitted_changed = count_changed_lines(&lines[kept_count..]);
    if omitted_changed == 0 {
        return Some(normalized);
    }
    let body = lines[..kept_count].join("\n");
    Some(format!("{body}\n[... {omitted_changed} more changed lines omitted]"))
}

pub fn allocate_diff_budget(
    entries: &[AllocatedCommitFile],
    budget_chars: usize,
    min_share: usize,
) -> Vec<AllocatedCommitFile> {
    if entries.is_empty() {
        return Vec::new();
    }
    let mut result = entries.to_vec();
    let candidates: Vec<usize> = result
        .iter()
        .enumerate()
        .filter(|(_, entry)| entry.patch.is_some() && entry.omit_reason.is_none())
        .map(|(i, _)| i)
        .collect();
    if candidates.is_empty() {
        return result;
    }

    let effective_min_share = min_share.max(1);
    let chosen: Vec<usize> = if budget_chars == 0 {
        Vec::new()
    } else if budget_chars / candidates.len() < effective_min_share {
        let keep_count = budget_chars / effective_min_share;
        let mut ranked = candidates.clone();
        ranked.sort_by(|&a, &b| {
            let doc_a = u8::from(is_test_or_doc_path(&result[a].file.path));
            let doc_b = u8::from(is_test_or_doc_path(&result[b].file.path));
            doc_a.cmp(&doc_b).then_with(|| {
                let size_a =
                    result[a].file.additions.unwrap_or(0) + result[a].file.deletions.unwrap_or(0);
                let size_b =
                    result[b].file.additions.unwrap_or(0) + result[b].file.deletions.unwrap_or(0);
                size_b.cmp(&size_a)
            })
        });
        ranked.truncate(keep_count);
        ranked
    } else {
        candidates.clone()
    };

    let chosen_set: HashSet<usize> = chosen.iter().copied().collect();
    for idx in &candidates {
        if !chosen_set.contains(idx) {
            result[*idx].patch = None;
            result[*idx].omit_reason = Some(OMIT_OVER_BUDGET.to_owned());
        }
    }

    let mut sorted = chosen;
    sorted.sort_by_key(|&idx| result[idx].patch.as_deref().map(utf16_len).unwrap_or(0));

    let mut remaining = budget_chars;
    for (pos, &idx) in sorted.iter().enumerate() {
        let files_left = sorted.len() - pos;
        let Some(patch) = result[idx].patch.clone() else {
            continue;
        };
        let patch_len = utf16_len(&patch);
        let share = patch_len.min(remaining / files_left);
        if share >= patch_len {
            remaining = remaining.saturating_sub(patch_len);
        } else {
            match cut_patch(&patch, share) {
                None => {
                    result[idx].patch = None;
                    result[idx].omit_reason = Some(OMIT_OVER_BUDGET.to_owned());
                }
                Some(cut) => {
                    let cut_len = utf16_len(&cut);
                    result[idx].patch = Some(cut);
                    remaining = remaining.saturating_sub(cut_len);
                }
            }
        }
    }
    result
}

fn summary_status_code(status: &str) -> &'static str {
    match status {
        "added" => "A",
        "deleted" => "D",
        "renamed" => "R",
        "copied" => "C",
        "untracked" => "U",
        "conflicted" => "!",
        _ => "M",
    }
}

pub fn format_summary_line(entry: &AllocatedCommitFile) -> String {
    let file = &entry.file;
    let code = summary_status_code(&file.status);
    let path_part = if matches!(file.status.as_str(), "renamed" | "copied") {
        if let Some(old) = file.old_path.as_deref().filter(|s| !s.is_empty()) {
            format!("{old} -> {}", file.path)
        } else {
            file.path.clone()
        }
    } else {
        file.path.clone()
    };

    let mut counts = String::new();
    if file.status != "deleted" {
        if file.status == "added" || file.status == "untracked" {
            if let Some(add) = file.additions {
                counts = format!(" (+{add})");
            }
        } else if file.additions.is_some() || file.deletions.is_some() {
            counts = format!(
                " (+{} -{})",
                file.additions.unwrap_or(0),
                file.deletions.unwrap_or(0)
            );
        }
    }

    let base = format!("{code}  {path_part}{counts}");
    match &entry.omit_reason {
        Some(reason) => format!("{base} [diff omitted: {reason}]"),
        None => base,
    }
}

pub fn render_change_summary(entries: &[AllocatedCommitFile], max_lines: usize) -> String {
    let shown = &entries[..entries.len().min(max_lines)];
    let mut lines: Vec<String> = shown.iter().map(format_summary_line).collect();
    let remaining = entries.len().saturating_sub(shown.len());
    if remaining > 0 {
        lines.push(format!("... and {remaining} more files"));
    }
    lines.join("\n")
}

const MAX_SCOPES: usize = 6;
const MAX_EXTRA_HISTORY_SCOPES: usize = 2;

const CONTAINER_SEGMENTS: &[&str] = &[
    "src",
    "packages",
    "apps",
    "modules",
    "libs",
    "lib",
    "pkg",
    "services",
    "crates",
    "cmd",
    "internal",
    "plugins",
    "components",
];

const NEVER_SUGGEST_SCOPES: &[&str] = &[
    "src",
    "main",
    "test",
    "tests",
    "java",
    "kotlin",
    "scala",
    "groovy",
    "resources",
    "lib",
    "app",
];

fn matches_source_root(path: &str) -> bool {
    let segs: Vec<&str> = path.split('/').collect();
    for i in 0..segs.len() {
        if segs[i] == "src"
            && i + 3 < segs.len()
            && matches!(segs[i + 1], "main" | "test")
            && !segs[i + 2].is_empty()
        {
            return true;
        }
    }
    false
}

fn scope_candidates_for_path(path: &str) -> Vec<String> {
    let segments: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    if segments.len() <= 1 {
        return Vec::new();
    }
    if matches_source_root(path) {
        return vec![segments[segments.len() - 2].to_ascii_lowercase()];
    }
    let first = segments[0];
    let candidate = if CONTAINER_SEGMENTS.contains(&first.to_ascii_lowercase().as_str())
        && segments.len() > 2
    {
        segments[1]
    } else {
        first
    };
    vec![candidate.to_ascii_lowercase()]
}

/// Parses `^\w+\(([^)]+)\)!?:` from a commit subject.
fn parse_history_scopes(subject: &str) -> Option<&str> {
    let trimmed = subject.trim();
    let bytes = trimmed.as_bytes();
    let mut i = 0;
    while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
        i += 1;
    }
    if i == 0 || i >= bytes.len() || bytes[i] != b'(' {
        return None;
    }
    let start = i + 1;
    let rest = &trimmed[start..];
    let close = rest.find(')')?;
    if close == 0 {
        return None;
    }
    let after = &rest[close + 1..];
    if after.starts_with(':') || after.starts_with("!:") {
        Some(&rest[..close])
    } else {
        None
    }
}

pub fn suggest_scopes(changed_paths: &[String], recent_subjects: &[String]) -> Vec<String> {
    if changed_paths.is_empty() {
        return Vec::new();
    }

    // Preserve insertion order for ties to match JS Map iteration order.
    let mut history_order: Vec<String> = Vec::new();
    let mut history_counts: HashMap<String, usize> = HashMap::new();
    for subject in recent_subjects {
        let Some(raw) = parse_history_scopes(subject) else {
            continue;
        };
        for scope in raw.split(',') {
            let name = scope.trim().to_ascii_lowercase();
            if name.is_empty() {
                continue;
            }
            if !history_counts.contains_key(&name) {
                history_order.push(name.clone());
            }
            *history_counts.entry(name).or_insert(0) += 1;
        }
    }

    let mut coverage_order: Vec<String> = Vec::new();
    let mut coverage: HashMap<String, HashSet<usize>> = HashMap::new();
    for (index, path) in changed_paths.iter().enumerate() {
        for candidate in scope_candidates_for_path(path) {
            if NEVER_SUGGEST_SCOPES.contains(&candidate.as_str()) {
                continue;
            }
            if !coverage.contains_key(&candidate) {
                coverage_order.push(candidate.clone());
            }
            coverage.entry(candidate).or_default().insert(index);
        }
    }

    let mut result: Vec<String> = Vec::new();
    let mut added: HashSet<String> = HashSet::new();
    fn push_scope(added: &mut HashSet<String>, result: &mut Vec<String>, name: String) {
        if added.contains(&name) || result.len() >= MAX_SCOPES {
            return;
        }
        added.insert(name.clone());
        result.push(name);
    }

    // 1. Path candidates also present in history, most files first.
    let mut tier1: Vec<String> = coverage_order
        .iter()
        .filter(|name| history_counts.contains_key(*name))
        .cloned()
        .collect();
    tier1.sort_by(|a, b| coverage[b].len().cmp(&coverage[a].len()));
    for name in tier1 {
        push_scope(&mut added, &mut result, name);
    }

    // 2. Other path candidates covering >= 30% of files, most files first.
    let threshold = (changed_paths.len() as f64) * 0.3;
    let mut tier2: Vec<String> = coverage_order
        .iter()
        .filter(|name| {
            !history_counts.contains_key(*name) && (coverage[*name].len() as f64) >= threshold
        })
        .cloned()
        .collect();
    tier2.sort_by(|a, b| coverage[b].len().cmp(&coverage[a].len()));
    for name in tier2 {
        push_scope(&mut added, &mut result, name);
    }

    // 3. Up to 2 remaining history scopes by frequency.
    let mut tier3: Vec<String> = history_order
        .into_iter()
        .filter(|name| !added.contains(name))
        .collect();
    tier3.sort_by(|a, b| history_counts[b].cmp(&history_counts[a]));
    for name in tier3.into_iter().take(MAX_EXTRA_HISTORY_SCOPES) {
        push_scope(&mut added, &mut result, name);
    }

    result.truncate(MAX_SCOPES);
    result
}

fn strip_type_prefix(subject: &str) -> &str {
    let bytes = subject.as_bytes();
    let mut i = 0;
    while i < bytes.len() && bytes[i].is_ascii_alphabetic() {
        i += 1;
    }
    if i == 0 {
        return subject;
    }
    if i < bytes.len() && bytes[i] == b'(' {
        if let Some(close) = subject[i + 1..].find(')') {
            i = i + 1 + close + 1;
        } else {
            return subject;
        }
    }
    if i < bytes.len() && bytes[i] == b'!' {
        i += 1;
    }
    if i < bytes.len() && bytes[i] == b':' {
        i += 1;
        while i < bytes.len() && matches!(bytes[i], b' ' | b'\t') {
            i += 1;
        }
        return &subject[i..];
    }
    subject
}

fn contains_han(s: &str) -> bool {
    s.chars().any(|c| ('\u{4E00}'..='\u{9FFF}').contains(&c))
}

fn contains_kana(s: &str) -> bool {
    s.chars().any(|c| ('\u{3040}'..='\u{30FF}').contains(&c))
}

pub fn commit_language(input: &BuildCommitPromptInput) -> String {
    match input.language.as_deref() {
        Some("zh") => return "Simplified Chinese".to_owned(),
        Some("en") => return "English".to_owned(),
        Some("custom") => {
            if let Some(custom) = input
                .custom_language
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                return custom.to_owned();
            }
        }
        _ => {}
    }

    let subjects: Vec<&str> = input
        .context
        .as_ref()
        .map(|ctx| ctx.recent_commits.as_slice())
        .unwrap_or(&[])
        .iter()
        .filter_map(|msg| {
            msg.split('\n')
                .next()
                .map(|line| line.trim_end_matches('\r').trim())
                .filter(|s| !s.is_empty())
        })
        .collect();

    if subjects.is_empty() {
        let ui = input
            .ui_language
            .as_deref()
            .unwrap_or("")
            .to_ascii_lowercase();
        if ui.starts_with("zh") {
            return "Simplified Chinese".to_owned();
        }
        if ui.starts_with("ja") {
            return "Japanese".to_owned();
        }
        return "English".to_owned();
    }

    let stripped: Vec<&str> = subjects.into_iter().map(strip_type_prefix).collect();
    let han_subjects: Vec<&&str> = stripped.iter().filter(|s| contains_han(s)).collect();
    if han_subjects.len() * 2 >= stripped.len() {
        let kana_in_han = han_subjects.iter().filter(|s| contains_kana(s)).count();
        return if kana_in_han * 2 > han_subjects.len() {
            "Japanese".to_owned()
        } else {
            "Simplified Chinese".to_owned()
        };
    }
    let kana_count = stripped.iter().filter(|s| contains_kana(s)).count();
    if kana_count * 2 >= stripped.len() {
        return "Japanese".to_owned();
    }
    "English".to_owned()
}

fn escape_xml_attr(value: &str) -> String {
    value.replace('&', "&amp;").replace('"', "&quot;")
}

pub fn build_commit_message_prompt(input: &BuildCommitPromptInput) -> String {
    let max_total = input
        .max_total_diff_chars
        .unwrap_or(DEFAULT_MAX_TOTAL_DIFF_CHARS);
    let min_share = input
        .min_file_diff_share
        .unwrap_or(DEFAULT_MIN_FILE_DIFF_SHARE);
    let exclude_globs: Vec<String> = match &input.exclude_globs {
        Some(custom) => custom
            .iter()
            .map(|g| g.trim().to_owned())
            .filter(|g| !g.is_empty())
            .collect(),
        None => DEFAULT_EXCLUDE_GLOBS
            .iter()
            .map(|&s| s.to_owned())
            .collect(),
    };

    let classified: Vec<AllocatedCommitFile> = input
        .files
        .iter()
        .map(|file| {
            let reason = file
                .omit_reason
                .clone()
                .or_else(|| classify_commit_file(file, &exclude_globs));
            if let Some(reason) = reason {
                return AllocatedCommitFile {
                    file: file.clone(),
                    patch: None,
                    omit_reason: Some(reason),
                };
            }
            let raw = file
                .diff_snippet
                .as_deref()
                .unwrap_or("")
                .replace("\r\n", "\n");
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return AllocatedCommitFile {
                    file: file.clone(),
                    patch: None,
                    omit_reason: None,
                };
            }
            AllocatedCommitFile {
                file: file.clone(),
                patch: Some(format_unified_file_patch(file, trimmed)),
                omit_reason: None,
            }
        })
        .collect();

    let allocated = allocate_diff_budget(&classified, max_total, min_share);
    let recent_commits: &[String] = input
        .context
        .as_ref()
        .map(|c| c.recent_commits.as_slice())
        .unwrap_or(&[]);
    let recent_subjects: Vec<String> = recent_commits
        .iter()
        .map(|m| {
            m.split('\n')
                .next()
                .unwrap_or("")
                .trim_end_matches('\r')
                .to_owned()
        })
        .collect();
    let conventions: &[(String, String)] = input
        .context
        .as_ref()
        .map(|c| c.conventions.as_slice())
        .unwrap_or(&[]);

    let changed_paths: Vec<String> = allocated.iter().map(|e| e.file.path.clone()).collect();
    let scope_candidates = suggest_scopes(&changed_paths, &recent_subjects);
    let change_summary = render_change_summary(&allocated, DEFAULT_MAX_SUMMARY_LINES);
    let diff = allocated
        .iter()
        .filter_map(|e| {
            if e.omit_reason.is_none() {
                e.patch.as_deref()
            } else {
                None
            }
        })
        .collect::<Vec<_>>()
        .join("\n\n");

    let mut input_parts: Vec<String> = Vec::new();

    if let Some(instructions) = input
        .instructions
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        input_parts.push(format!(
            "<additional_instructions>\n{instructions}\n</additional_instructions>"
        ));
    }

    if !conventions.is_empty() {
        let inner = conventions
            .iter()
            .map(|(source, text)| {
                format!(
                    "<source name=\"{}\">\n{}\n</source>",
                    escape_xml_attr(source),
                    text.trim()
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        input_parts.push(format!(
            "<repository_conventions>\n{inner}\n</repository_conventions>"
        ));
    }

    if !recent_commits.is_empty() {
        let inner = recent_commits
            .iter()
            .map(|msg| format!("<commit>\n{}\n</commit>", msg.trim()))
            .collect::<Vec<_>>()
            .join("\n");
        input_parts.push(format!("<recent_commits>\n{inner}\n</recent_commits>"));
    }

    if !scope_candidates.is_empty() {
        input_parts.push(format!(
            "<scope_candidates>{}</scope_candidates>",
            scope_candidates.join(", ")
        ));
    }

    let branch = input.branch.trim();
    if !branch.is_empty() {
        input_parts.push(format!("<branch>{branch}</branch>"));
    }

    if !change_summary.trim().is_empty() {
        input_parts.push(format!(
            "<change_summary>\n{}\n</change_summary>",
            change_summary.trim()
        ));
    }

    if !diff.trim().is_empty() {
        input_parts.push(format!("<diff>\n{}\n</diff>", diff.trim()));
    }

    input_parts.push("Write the commit message for these changes.".to_owned());

    let repo_path = input
        .repo_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            let trimmed = input.repo_name.trim();
            (!trimmed.is_empty()).then_some(trimmed)
        })
        .unwrap_or(".");
    let lang = commit_language(input);
    let header = COMMIT_PROMPT_TEMPLATE
        .trim()
        .replacen("{{language}}", &lang, 1)
        .replacen("{{repo_path}}", repo_path, 1);

    format!("{header}\n\n# Input\n\n{}", input_parts.join("\n\n"))
}

// ---------------------------------------------------------------------------
// Response normalization (exact port of normalizeGeneratedCommitMessage)
// ---------------------------------------------------------------------------

const OPEN_COMMIT_TAG: &str = "<commit_message>";
const CLOSE_COMMIT_TAG: &str = "</commit_message>";

fn strip_think_blocks(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    loop {
        let lower = rest.to_ascii_lowercase();
        let Some(start) = lower.find("<think>") else {
            out.push_str(rest);
            break;
        };
        out.push_str(&rest[..start]);
        let after_open = &lower[start + "<think>".len()..];
        if let Some(close_rel) = after_open.find("</think>") {
            let skip_end = start + "<think>".len() + close_rel + "</think>".len();
            rest = &rest[skip_end..];
        } else {
            // Unterminated <think>: only strip if nothing non-whitespace preceded it.
            if out.trim().is_empty() {
                out.clear();
            } else {
                out.push_str(&rest[start..]);
            }
            break;
        }
    }
    out
}

fn is_preamble_line(line: &str) -> bool {
    let trimmed = line.trim();
    let Some(body) = trimmed
        .strip_suffix(':')
        .or_else(|| trimmed.strip_suffix('：'))
        .map(str::trim_end)
    else {
        return false;
    };
    let lower = body.to_ascii_lowercase();
    let collapsed = lower.split_whitespace().collect::<Vec<_>>().join(" ");
    if matches!(
        collapsed.as_str(),
        "commit message"
            | "git commit message"
            | "suggested commit message"
            | "suggested git commit message"
            | "proposed commit message"
            | "proposed git commit message"
            | "generated commit message"
            | "generated git commit message"
            | "以下是提交信息"
            | "以下是建议的提交信息"
            | "以下是生成的提交信息"
            | "建议提交信息"
            | "建议的提交信息"
            | "生成提交信息"
            | "生成的提交信息"
            | "提交信息"
    ) {
        return true;
    }
    if let Some(after_here) = collapsed
        .strip_prefix("here's ")
        .or_else(|| collapsed.strip_prefix("here is "))
    {
        let after_art = after_here
            .strip_prefix("a ")
            .or_else(|| after_here.strip_prefix("the "))
            .unwrap_or(after_here);
        let after_adj = after_art
            .strip_prefix("suggested ")
            .or_else(|| after_art.strip_prefix("proposed "))
            .or_else(|| after_art.strip_prefix("generated "))
            .unwrap_or(after_art);
        let after_git = after_adj.strip_prefix("git ").unwrap_or(after_adj);
        return after_git == "commit message";
    }
    false
}

fn strip_inline_prefix(text: &str) -> &str {
    // Check Chinese prefixes first.
    for prefix in [
        "建议的提交信息",
        "建议提交信息",
        "生成的提交信息",
        "生成提交信息",
        "提交信息",
    ] {
        if let Some(rest) = text.strip_prefix(prefix) {
            let trimmed = rest.trim_start();
            if let Some(after_colon) = trimmed
                .strip_prefix(':')
                .or_else(|| trimmed.strip_prefix('：'))
            {
                return after_colon.trim_start();
            }
        }
    }
    // Check English prefixes case-insensitively.
    let lower = text.to_ascii_lowercase();
    for prefix in [
        "suggested git commit message",
        "suggested commit message",
        "proposed git commit message",
        "proposed commit message",
        "generated git commit message",
        "generated commit message",
        "git commit message",
        "commit message",
    ] {
        if lower.starts_with(prefix) {
            let rest = &text[prefix.len()..];
            let trimmed = rest.trim_start();
            if let Some(after_colon) = trimmed
                .strip_prefix(':')
                .or_else(|| trimmed.strip_prefix('：'))
            {
                return after_colon.trim_start();
            }
        }
    }
    text
}

fn unwrap_single_fenced_block(text: &str) -> String {
    if !text.starts_with("```") {
        return text.to_owned();
    }
    let Some(first_nl) = text.find('\n') else {
        return text.to_owned();
    };
    let opening = text[..first_nl].trim_end();
    let lang = &opening[3..];
    if !lang
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'#' | b'+' | b'.' | b'_' | b'-'))
    {
        return text.to_owned();
    }
    let body = &text[first_nl + 1..];
    let Some(close_idx) = body.rfind("```") else {
        return text.to_owned();
    };
    if body[close_idx..].trim() != "```" {
        return text.to_owned();
    }
    body[..close_idx].trim().to_owned()
}

fn unwrap_outer_quotes(text: &str) -> String {
    if text.chars().count() < 2 {
        return text.to_owned();
    }
    for (open, close) in [
        ("\"", "\""),
        ("'", "'"),
        ("“", "”"),
        ("「", "」"),
        ("`", "`"),
    ] {
        if !text.starts_with(open) || !text.ends_with(close) {
            continue;
        }
        let inner = &text[open.len()..text.len() - close.len()];
        if open == "`" && inner.contains('`') {
            continue;
        }
        if open == close && open != "`" {
            let count = inner.matches(open).count();
            if count % 2 != 0 {
                continue;
            }
        }
        return inner.trim().to_owned();
    }
    text.to_owned()
}

fn collapse_blank_lines(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut newlines = 0usize;
    for ch in text.chars() {
        if ch == '\n' {
            newlines += 1;
            if newlines <= 2 {
                out.push('\n');
            }
        } else {
            newlines = 0;
            out.push(ch);
        }
    }
    out
}

pub fn normalize_generated_commit_message(raw: &str) -> String {
    let normalized = raw.replace("\r\n", "\n");
    let mut text = strip_think_blocks(&normalized);

    if let Some(last_open) = text.rfind(OPEN_COMMIT_TAG) {
        let after_open = last_open + OPEN_COMMIT_TAG.len();
        text = match text[after_open..].find(CLOSE_COMMIT_TAG) {
            Some(rel_close) => text[after_open..after_open + rel_close].to_owned(),
            None => text[after_open..].to_owned(),
        };
    }

    text = text.trim().to_owned();
    if text.is_empty() {
        return String::new();
    }

    // 3. Preamble + fenced block, or standalone fenced block.
    if let Some(first_nl) = text.find('\n') {
        let first_line = text[..first_nl].trim();
        let rest = text[first_nl + 1..].trim_start_matches('\n');
        if is_preamble_line(first_line) && rest.starts_with("```") {
            let unwrapped = unwrap_single_fenced_block(rest);
            if unwrapped != rest {
                text = unwrapped;
            } else {
                text = unwrap_single_fenced_block(&text);
            }
        } else {
            text = unwrap_single_fenced_block(&text);
        }
    } else {
        text = unwrap_single_fenced_block(&text);
    }

    // 4. Strip standalone preamble line(s) or generic colon preface + blank line.
    let mut lines: Vec<&str> = text.split('\n').collect();
    while !lines.is_empty() && is_preamble_line(lines[0]) {
        lines.remove(0);
        while !lines.is_empty() && lines[0].trim().is_empty() {
            lines.remove(0);
        }
    }
    if lines.len() >= 3
        && lines[1].trim().is_empty()
        && (lines[0].trim_end().ends_with(':') || lines[0].trim_end().ends_with('：'))
    {
        lines.drain(0..2);
    }
    text = lines.join("\n").trim().to_owned();

    // 5. Re-check fenced block, inline prefixes, outer quotes, and stray fences.
    text = unwrap_single_fenced_block(&text);
    text = strip_inline_prefix(&text).trim().to_owned();
    text = unwrap_outer_quotes(&text);

    if text.starts_with("```") {
        if let Some(nl) = text.find('\n') {
            text = text[nl + 1..].to_owned();
        } else {
            text = text[3..].to_owned();
        }
    }
    if let Some(stripped) = text.strip_suffix("```") {
        text = stripped.strip_suffix('\n').unwrap_or(stripped).to_owned();
    }
    text = text.trim().to_owned();

    // 6. Trim trailing horizontal whitespace per line and collapse >=3 newlines.
    let cleaned = text
        .split('\n')
        .map(|line| line.trim_end_matches([' ', '\t']))
        .collect::<Vec<_>>()
        .join("\n");
    collapse_blank_lines(&cleaned).trim().to_owned()
}

/// Deterministic fallback map builder for tests & golden checks.
pub fn summarize_excluded_counts(entries: &[AllocatedCommitFile]) -> BTreeMap<String, usize> {
    let mut counts = BTreeMap::new();
    for entry in entries {
        if let Some(reason) = &entry.omit_reason {
            *counts.entry(reason.clone()).or_insert(0) += 1;
        }
    }
    counts
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(path: &str, status: &str) -> CommitFileContext {
        CommitFileContext {
            path: path.to_owned(),
            old_path: None,
            status: status.to_owned(),
            has_staged: false,
            has_unstaged: true,
            additions: Some(3),
            deletions: Some(1),
            diff_snippet: None,
            is_binary: false,
            is_truncated: false,
            omit_reason: None,
        }
    }

    #[test]
    fn glob_matches_root_and_nested_exclude_patterns() {
        assert!(glob_matches("**/package-lock.json", "package-lock.json"));
        assert!(glob_matches("**/package-lock.json", "apps/web/package-lock.json"));
        assert!(!glob_matches("**/package-lock.json", "apps/web/my-package-lock.json"));
        assert!(glob_matches("**/*.min.js", "dist/app.min.js"));
        assert!(glob_matches("**/node_modules/**", "node_modules/pkg/index.js"));
        assert!(glob_matches("**/node_modules/**", "a/b/node_modules/x/y.js"));
        assert!(glob_matches("**/*.generated.*", "src/api.generated.ts"));
    }

    #[test]
    fn classify_precedence_matches_ts() {
        let globs: Vec<String> = DEFAULT_EXCLUDE_GLOBS.iter().map(|s| (*s).to_owned()).collect();
        let mut f = file("package-lock.json", "deleted");
        f.is_binary = true;
        assert_eq!(classify_commit_file(&f, &globs).as_deref(), Some("binary"));

        f.is_binary = false;
        assert_eq!(classify_commit_file(&f, &globs).as_deref(), Some("deleted"));

        f.status = "modified".into();
        assert_eq!(classify_commit_file(&f, &globs).as_deref(), Some("excluded"));

        let mut minified = file("src/bundle.js", "modified");
        minified.diff_snippet = Some(format!("+{}", "a".repeat(1001)));
        assert_eq!(
            classify_commit_file(&minified, &globs).as_deref(),
            Some("minified or generated")
        );
    }

    #[test]
    fn cut_patch_preserves_headers_and_counts_omitted_lines() {
        let patch = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,3 +1,5 @@\n+line1\n+line2\n+line3\n+line4";
        // Header is 63 chars; +line1 takes 7 (total 70); +line2 would take 77.
        let cut = cut_patch(patch, 72).unwrap();
        assert!(cut.starts_with("diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,3 +1,5 @@\n+line1\n"));
        assert!(cut.ends_with("[... 3 more changed lines omitted]"));
        assert!(cut_patch(patch, 10).is_none());
    }

    #[test]
    fn water_filling_budget_prioritizes_non_docs_and_keeps_short_files_whole() {
        let entries = vec![
            AllocatedCommitFile {
                file: file("README.md", "modified"),
                patch: Some(format!("diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n+{}", "x".repeat(800))),
                omit_reason: None,
            },
            AllocatedCommitFile {
                file: file("src/core.rs", "modified"),
                patch: Some("diff --git a/src/core.rs b/src/core.rs\n--- a/src/core.rs\n+++ b/src/core.rs\n@@ -1 +1 @@\n+ok".into()),
                omit_reason: None,
            },
        ];
        // Tight budget forces selecting only 1 file (min_share 600, budget 700 -> keepCount = 1).
        let allocated = allocate_diff_budget(&entries, 700, 600);
        assert_eq!(allocated[0].omit_reason.as_deref(), Some("over budget"));
        assert!(allocated[0].patch.is_none());
        assert!(allocated[1].omit_reason.is_none());
        assert!(allocated[1].patch.is_some());
    }

    #[test]
    fn suggest_scopes_matches_three_tier_ts_rules() {
        let paths = vec![
            "src/auth/login.ts".to_owned(),
            "src/auth/token.ts".to_owned(),
            "src/billing/invoice.ts".to_owned(),
        ];
        let recent = vec![
            "fix(billing): handle refunds".to_owned(),
            "feat(ui): add toolbar".to_owned(),
            "chore(ui): tweak gap".to_owned(),
        ];
        // billing is in path+history -> first; auth covers 2/3 (>=30%) -> second; ui is extra history -> third.
        assert_eq!(suggest_scopes(&paths, &recent), vec!["billing", "auth", "ui"]);
    }

    #[test]
    fn commit_language_detects_chinese_japanese_english_and_overrides() {
        let mut input = BuildCommitPromptInput {
            repo_name: "shop".into(),
            branch: "main".into(),
            files: vec![],
            context: Some(CommitContextInput {
                recent_commits: vec![
                    "feat(orders): 修复重复退款问题".into(),
                    "fix(pay): 补齐重试校验".into(),
                ],
                conventions: vec![],
            }),
            ..Default::default()
        };
        assert_eq!(commit_language(&input), "Simplified Chinese");

        input.language = Some("en".into());
        assert_eq!(commit_language(&input), "English");

        input.language = Some("custom".into());
        input.custom_language = Some("Korean".into());
        assert_eq!(commit_language(&input), "Korean");
    }

    #[test]
    fn golden_prompt_and_response_normalization_match_ts() {
        let mut f = file("src/orders/refund.rs", "modified");
        f.diff_snippet = Some("@@ -10,2 +10,3 @@\n fn retry() {\n-    let n = 2;\n+    let n = 4;\n }".into());
        let input = BuildCommitPromptInput {
            repo_name: "orders".into(),
            repo_path: Some("/srv/tasks/refund-042/orders".into()),
            branch: "helm/refund-042".into(),
            files: vec![f],
            context: Some(CommitContextInput {
                recent_commits: vec!["fix(orders): prevent duplicate charge".into()],
                conventions: vec![("CONTRIBUTING.md".into(), "Use Conventional Commits.".into())],
            }),
            language: Some("en".into()),
            instructions: Some("Keep subject under 50 chars.".into()),
            ..Default::default()
        };
        let prompt = build_commit_message_prompt(&input);
        assert!(prompt.contains("Write the subject and the body in English."));
        assert!(prompt.contains("Paths in the input are relative to the repository root, /srv/tasks/refund-042/orders."));
        assert!(prompt.contains("<additional_instructions>\nKeep subject under 50 chars.\n</additional_instructions>"));
        assert!(prompt.contains("<source name=\"CONTRIBUTING.md\">\nUse Conventional Commits.\n</source>"));
        assert!(prompt.contains("<scope_candidates>orders</scope_candidates>"));
        assert!(prompt.contains("<branch>helm/refund-042</branch>"));
        assert!(prompt.contains("M  src/orders/refund.rs (+3 -1)"));
        assert!(prompt.contains("diff --git a/src/orders/refund.rs b/src/orders/refund.rs"));
        assert!(prompt.ends_with("Write the commit message for these changes."));

        let raw = "<think>checking diff</think>\nSure! Here is the suggested commit message:\n\n<commit_message>\n```text\nfix(orders): retry duplicate refund guard   \n\n\n- Increase retry budget to 4\n```\n</commit_message>";
        assert_eq!(
            normalize_generated_commit_message(raw),
            "fix(orders): retry duplicate refund guard\n\n- Increase retry budget to 4"
        );

        let cn_raw = "以下是建议的提交信息：\n\n「fix(orders): 修复重复退款校验」";
        assert_eq!(
            normalize_generated_commit_message(cn_raw),
            "fix(orders): 修复重复退款校验"
        );

        // Multi-block <commit_message> takes the last block and strips narration.
        let multi_block = [
            "<think>Let me check git log first.</think>",
            "I inspected the history.",
            "<commit_message>",
            "feat(review): draft earlier",
            "</commit_message>",
            "Refining:",
            "<commit_message>",
            "feat(git): port CommitQuill prompt and budget allocator",
            "",
            "- add water-filling diff allocation",
            "</commit_message>",
            "Done!",
        ]
        .join("\n");
        assert_eq!(
            normalize_generated_commit_message(&multi_block),
            "feat(git): port CommitQuill prompt and budget allocator\n\n- add water-filling diff allocation"
        );
        assert_eq!(
            normalize_generated_commit_message("   <think>still thinking without close"),
            ""
        );
        assert_eq!(
            normalize_generated_commit_message(
                "Summary of your changes:\n\nfix(auth): refresh token before expiry"
            ),
            "fix(auth): refresh token before expiry"
        );
        assert_eq!(
            normalize_generated_commit_message("建议提交信息：refactor(review): simplify diff batching"),
            "refactor(review): simplify diff batching"
        );
        assert_eq!(
            normalize_generated_commit_message("\"fix(parser): handle `null` values cleanly\""),
            "fix(parser): handle `null` values cleanly"
        );
        assert_eq!(
            normalize_generated_commit_message("`foo` and `bar` updated"),
            "`foo` and `bar` updated"
        );

        // Summary line cap at 300 with overflow count.
        let many: Vec<AllocatedCommitFile> = (0..305)
            .map(|i| AllocatedCommitFile {
                file: file(&format!("src/f{i}.ts"), "modified"),
                patch: None,
                omit_reason: None,
            })
            .collect();
        let summary = render_change_summary(&many, DEFAULT_MAX_SUMMARY_LINES);
        assert_eq!(summary.lines().count(), 301);
        assert!(summary.ends_with("... and 5 more files"));

        // Java/Kotlin source-root scope extraction.
        let scopes = suggest_scopes(
            &[
                "packages/auth/login.ts".into(),
                "packages/auth/token.ts".into(),
                "packages/billing/invoice.ts".into(),
                "src/main/kotlin/com/example/orders/OrderService.kt".into(),
            ],
            &["fix(billing): handle retry".into(), "feat(ui): add button".into()],
        );
        assert_eq!(scopes[0], "billing");
        assert!(scopes.contains(&"auth".to_owned()));
        assert!(!scopes.contains(&"packages".to_owned()));
        assert!(!scopes.contains(&"src".to_owned()));
    }
}
