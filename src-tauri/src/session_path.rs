use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde_json::Value;

const AGY_APP_DATA_DIRS: [&str; 4] = [
    "antigravity-cli",
    "antigravity",
    "antigravity-ide",
    "antigravity-idea",
];
const CODEX_SESSIONS_MAX_DEPTH: usize = 5;
const CODEX_ARCHIVED_MAX_DEPTH: usize = 2;
const PI_SESSIONS_MAX_DEPTH: usize = 4;
const PI_HEADER_SCAN_CAP: usize = 2000;
const PI_HEADER_LINE_CAP: u64 = 4 * 1024;
const KIMI_INDEX_MAX_BYTES: u64 = 16 * 1024 * 1024;

pub(crate) fn resolve_session_path(
    harness: &str,
    session_id: &str,
    hint_path: Option<&str>,
    claude_projects_root: &Path,
    home: Option<&Path>,
    env: &HashMap<String, String>,
) -> Option<PathBuf> {
    if !valid_session_id(session_id) {
        return None;
    }
    let hint = hint_path
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(Path::new);
    match harness {
        "claude" => resolve_claude(claude_projects_root, session_id, hint),
        "codex" => resolve_codex(home, env, session_id, hint),
        "antigravity" => resolve_antigravity(home, env, session_id),
        "kimi" => resolve_kimi(home, env, session_id),
        "pi" => resolve_pi(home, env, session_id),
        "opencode" => resolve_opencode(home, env, session_id),
        _ => None,
    }
}

fn valid_session_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 256
        && id != "."
        && !id.contains('/')
        && !id.contains('\\')
        && !id.contains("..")
        && !id.contains('\0')
}

fn env_path(env: &HashMap<String, String>, key: &str, home: Option<&Path>) -> Option<PathBuf> {
    let raw = env.get(key)?.trim();
    if raw.is_empty() {
        return None;
    }
    let path = PathBuf::from(raw);
    if path.is_absolute() {
        Some(path)
    } else {
        home.map(|h| h.join(path))
    }
}

fn plain_dir(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|meta| meta.file_type().is_dir())
        .unwrap_or(false)
}

fn plain_file(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|meta| meta.file_type().is_file())
        .unwrap_or(false)
}

fn mtime_ms(path: &Path) -> i64 {
    fs::symlink_metadata(path)
        .ok()
        .and_then(|meta| meta.modified().ok())
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

fn contained_file(root: &Path, candidate: &Path) -> Option<PathBuf> {
    if !plain_file(candidate) {
        return None;
    }
    let canon_root = fs::canonicalize(root).ok()?;
    let canon_candidate = fs::canonicalize(candidate).ok()?;
    (canon_candidate.starts_with(&canon_root) && canon_candidate.is_file())
        .then_some(canon_candidate)
}

fn contained_dir(root: &Path, candidate: &Path) -> Option<PathBuf> {
    if !plain_dir(candidate) {
        return None;
    }
    let canon_root = fs::canonicalize(root).ok()?;
    let canon_candidate = fs::canonicalize(candidate).ok()?;
    (canon_candidate.starts_with(&canon_root)
        && canon_candidate != canon_root
        && canon_candidate.is_dir())
    .then_some(canon_candidate)
}

fn resolve_claude(projects_root: &Path, session_id: &str, hint: Option<&Path>) -> Option<PathBuf> {
    if let Some(hint_path) = hint {
        let valid_name = hint_path.extension().and_then(|e| e.to_str()) == Some("jsonl")
            && hint_path.file_stem().and_then(|s| s.to_str()) == Some(session_id);
        if valid_name {
            if let Some(path) = contained_file(projects_root, hint_path) {
                return Some(path);
            }
        }
    }
    let found = crate::history::find_session_file(projects_root, session_id).ok()?;
    contained_file(projects_root, &found)
}

fn is_codex_rollout_prefix(prefix: &str) -> bool {
    let Some(ts) = prefix
        .strip_prefix("rollout-")
        .and_then(|s| s.strip_suffix('-'))
    else {
        return false;
    };
    let bytes = ts.as_bytes();
    bytes.len() == 19
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes[10] == b'T'
        && bytes[13] == b'-'
        && bytes[16] == b'-'
        && bytes
            .iter()
            .enumerate()
            .all(|(i, b)| matches!(i, 4 | 7 | 10 | 13 | 16) || b.is_ascii_digit())
}

fn matches_codex_filename(name: &str, session_id: &str) -> Option<bool> {
    if name.contains(".orphaned-") || name.contains(".superseded-") {
        return None;
    }
    let (stem, compressed) = if let Some(base) = name.strip_suffix(".jsonl.zst") {
        (base, true)
    } else if let Some(base) = name.strip_suffix(".jsonl") {
        (base, false)
    } else {
        return None;
    };
    let matches = stem == session_id
        || stem
            .strip_suffix(session_id)
            .is_some_and(is_codex_rollout_prefix);
    matches.then_some(compressed)
}

fn scan_codex_dir(
    root: &Path,
    dir: &Path,
    session_id: &str,
    depth: usize,
    max_depth: usize,
    in_sessions: bool,
    best: &mut Option<((bool, bool, i64), PathBuf)>,
) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        if file_type.is_file() {
            let file_name = entry.file_name();
            let Some(compressed) =
                matches_codex_filename(&file_name.to_string_lossy(), session_id)
            else {
                continue;
            };
            let Some(canon) = contained_file(root, &path) else {
                continue;
            };
            let rank = (in_sessions, !compressed, mtime_ms(&canon));
            if best.as_ref().is_none_or(|(prev, _)| rank > *prev) {
                *best = Some((rank, canon));
            }
        } else if file_type.is_dir() && depth < max_depth {
            scan_codex_dir(
                root,
                &path,
                session_id,
                depth + 1,
                max_depth,
                in_sessions,
                best,
            );
        }
    }
}

fn resolve_codex(
    home: Option<&Path>,
    env: &HashMap<String, String>,
    session_id: &str,
    hint: Option<&Path>,
) -> Option<PathBuf> {
    let codex_root =
        env_path(env, "CODEX_HOME", home).or_else(|| home.map(|h| h.join(".codex")))?;
    let sessions = codex_root.join("sessions");
    let archived = codex_root.join("archived_sessions");

    if let Some(hint_path) = hint {
        let name_ok = hint_path
            .file_name()
            .and_then(|n| n.to_str())
            .and_then(|n| matches_codex_filename(n, session_id))
            .is_some();
        if name_ok {
            if let Some(path) = contained_file(&sessions, hint_path)
                .or_else(|| contained_file(&archived, hint_path))
            {
                return Some(path);
            }
        }
    }

    let mut best = None;
    if plain_dir(&sessions) {
        scan_codex_dir(
            &sessions,
            &sessions,
            session_id,
            0,
            CODEX_SESSIONS_MAX_DEPTH,
            true,
            &mut best,
        );
    }
    if best.is_none() && plain_dir(&archived) {
        scan_codex_dir(
            &archived,
            &archived,
            session_id,
            0,
            CODEX_ARCHIVED_MAX_DEPTH,
            false,
            &mut best,
        );
    }
    best.map(|(_, path)| path)
}

fn resolve_antigravity(
    home: Option<&Path>,
    env: &HashMap<String, String>,
    session_id: &str,
) -> Option<PathBuf> {
    let gemini_dir = env_path(env, "ANTIGRAVITY_GEMINI_DIR", home)
        .or_else(|| home.map(|h| h.join(".gemini")))?;
    for app_dir in AGY_APP_DATA_DIRS {
        let brain = gemini_dir.join(app_dir).join("brain");
        if !plain_dir(&brain) {
            continue;
        }
        let candidate = brain.join(session_id);
        let Some(canon_brain) = fs::canonicalize(&brain).ok() else {
            continue;
        };
        if let Some(canon_dir) = contained_dir(&brain, &candidate) {
            if canon_dir.parent() == Some(canon_brain.as_path())
                && canon_dir.file_name().and_then(|n| n.to_str()) == Some(session_id)
            {
                return Some(canon_dir);
            }
        }
    }
    None
}

fn kimi_candidate_ids(session_id: &str) -> Vec<String> {
    if session_id.starts_with("session_") {
        vec![session_id.to_string()]
    } else {
        vec![session_id.to_string(), format!("session_{session_id}")]
    }
}

fn resolve_kimi_from_index(
    kimi_root: &Path,
    sessions_dir: &Path,
    ids: &[String],
) -> Option<PathBuf> {
    let index_path = kimi_root.join("session_index.jsonl");
    if !plain_file(&index_path) {
        return None;
    }
    let meta = fs::symlink_metadata(&index_path).ok()?;
    if meta.len() > KIMI_INDEX_MAX_BYTES {
        return None;
    }
    let reader = BufReader::new(File::open(&index_path).ok()?);
    let mut matched_dir: Option<String> = None;
    for line in reader.lines().map_while(Result::ok) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(record) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let Some(id) = record.get("sessionId").and_then(Value::as_str) else {
            continue;
        };
        if ids.iter().any(|target| target == id) {
            if let Some(dir) = record.get("sessionDir").and_then(Value::as_str) {
                matched_dir = Some(dir.to_string());
            }
        }
    }
    let dir = matched_dir?;
    contained_dir(sessions_dir, Path::new(&dir))
}

fn scan_kimi_sessions_root(sessions_dir: &Path, ids: &[String]) -> Option<PathBuf> {
    if !plain_dir(sessions_dir) {
        return None;
    }
    let entries = fs::read_dir(sessions_dir).ok()?;
    let mut best: Option<(i64, PathBuf)> = None;
    for workspace in entries.flatten() {
        let Ok(ft) = workspace.file_type() else {
            continue;
        };
        if !ft.is_dir() {
            continue;
        }
        let name = workspace.file_name();
        if name.to_string_lossy().starts_with('.') {
            continue;
        }
        let ws_path = workspace.path();
        for id in ids {
            let candidate = ws_path.join(id);
            if let Some(canon) = contained_dir(sessions_dir, &candidate) {
                let rank = mtime_ms(&canon);
                if best.as_ref().is_none_or(|(prev, _)| rank > *prev) {
                    best = Some((rank, canon));
                }
            }
        }
    }
    best.map(|(_, path)| path)
}

fn resolve_kimi(
    home: Option<&Path>,
    env: &HashMap<String, String>,
    session_id: &str,
) -> Option<PathBuf> {
    let ids = kimi_candidate_ids(session_id);
    if let Some(kimi_root) =
        env_path(env, "KIMI_CODE_HOME", home).or_else(|| home.map(|h| h.join(".kimi-code")))
    {
        let sessions_dir = kimi_root.join("sessions");
        if plain_dir(&sessions_dir) {
            if let Some(path) = resolve_kimi_from_index(&kimi_root, &sessions_dir, &ids) {
                return Some(path);
            }
            if let Some(path) = scan_kimi_sessions_root(&sessions_dir, &ids) {
                return Some(path);
            }
        }
    }
    let legacy_sessions = home.map(|h| h.join(".kimi/sessions"))?;
    scan_kimi_sessions_root(&legacy_sessions, &ids)
}

fn matches_pi_filename(name: &str, session_id: &str) -> bool {
    let Some(stem) = name.strip_suffix(".jsonl") else {
        return false;
    };
    stem == session_id
        || stem
            .strip_suffix(session_id)
            .is_some_and(|prefix| prefix.ends_with('_'))
}

fn pi_header_matches(path: &Path, session_id: &str) -> bool {
    let Ok(file) = File::open(path) else {
        return false;
    };
    let mut line = String::new();
    let mut reader = BufReader::new(file.take(PI_HEADER_LINE_CAP));
    if reader.read_line(&mut line).ok().unwrap_or(0) == 0 {
        return false;
    }
    let Ok(record) = serde_json::from_str::<Value>(line.trim()) else {
        return false;
    };
    record.get("type").and_then(Value::as_str) == Some("session")
        && (record.get("id").and_then(Value::as_str) == Some(session_id)
            || record.get("sessionId").and_then(Value::as_str) == Some(session_id))
}

fn collect_pi_jsonl_files(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        if ft.is_file() {
            if path.extension().and_then(|e| e.to_str()) == Some("jsonl") {
                out.push(path);
            }
        } else if ft.is_dir() && depth < PI_SESSIONS_MAX_DEPTH {
            collect_pi_jsonl_files(&path, depth + 1, out);
        }
    }
}

fn resolve_pi(
    home: Option<&Path>,
    env: &HashMap<String, String>,
    session_id: &str,
) -> Option<PathBuf> {
    let pi_root = env_path(env, "PI_CODING_AGENT_DIR", home)
        .or_else(|| home.map(|h| h.join(".pi/agent")))?;
    let sessions_dir = pi_root.join("sessions");
    if !plain_dir(&sessions_dir) {
        return None;
    }
    let mut files = Vec::new();
    collect_pi_jsonl_files(&sessions_dir, 0, &mut files);

    let mut best: Option<(i64, PathBuf)> = None;
    for path in &files {
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !matches_pi_filename(name, session_id) {
            continue;
        }
        if let Some(canon) = contained_file(&sessions_dir, path) {
            let rank = mtime_ms(&canon);
            if best.as_ref().is_none_or(|(prev, _)| rank > *prev) {
                best = Some((rank, canon));
            }
        }
    }
    if let Some((_, path)) = best {
        return Some(path);
    }

    for path in files.into_iter().take(PI_HEADER_SCAN_CAP) {
        let Some(canon) = contained_file(&sessions_dir, &path) else {
            continue;
        };
        if !pi_header_matches(&canon, session_id) {
            continue;
        }
        let rank = mtime_ms(&canon);
        if best.as_ref().is_none_or(|(prev, _)| rank > *prev) {
            best = Some((rank, canon));
        }
    }
    best.map(|(_, path)| path)
}

fn resolve_opencode(
    home: Option<&Path>,
    env: &HashMap<String, String>,
    session_id: &str,
) -> Option<PathBuf> {
    let data_root = env_path(env, "XDG_DATA_HOME", home)
        .or_else(|| home.map(|h| h.join(".local/share")))?;
    let sessions_dir = data_root.join("opencode/storage/session");
    if !plain_dir(&sessions_dir) {
        return None;
    }
    let filename = format!("{session_id}.json");
    let direct = sessions_dir.join(&filename);
    if let Some(canon) = contained_file(&sessions_dir, &direct) {
        return Some(canon);
    }
    let entries = fs::read_dir(&sessions_dir).ok()?;
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if !ft.is_dir() {
            continue;
        }
        let candidate = entry.path().join(&filename);
        if let Some(canon) = contained_file(&sessions_dir, &candidate) {
            return Some(canon);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "helm-session-path-{label}-{}",
                crate::history::new_uuid_v4()
            ));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn write(&self, rel: &str, content: &str) -> PathBuf {
            let path = self.0.join(rel);
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            fs::write(&path, content).unwrap();
            path
        }

        fn mkdir(&self, rel: &str) -> PathBuf {
            let path = self.0.join(rel);
            fs::create_dir_all(&path).unwrap();
            path
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn resolves_claude_with_and_without_hint_and_rejects_escape() {
        let tmp = TempDir::new("claude");
        let projects = tmp.mkdir(".claude/projects");
        let session = tmp.write(".claude/projects/demo-app/abc-123.jsonl", "{}\n");
        let outside = tmp.write("outside/abc-123.jsonl", "{}\n");
        let env = HashMap::new();

        let from_scan = resolve_session_path(
            "claude",
            "abc-123",
            None,
            &projects,
            Some(&tmp.0),
            &env,
        )
        .unwrap();
        assert_eq!(from_scan, fs::canonicalize(&session).unwrap());

        let from_outside_hint = resolve_session_path(
            "claude",
            "abc-123",
            Some(outside.to_str().unwrap()),
            &projects,
            Some(&tmp.0),
            &env,
        )
        .unwrap();
        assert_eq!(from_outside_hint, fs::canonicalize(&session).unwrap());

        assert!(resolve_session_path(
            "claude",
            "../abc-123",
            None,
            &projects,
            Some(&tmp.0),
            &env
        )
        .is_none());
    }

    #[test]
    fn resolves_codex_preferring_active_plain_jsonl_over_archived_and_zst() {
        let tmp = TempDir::new("codex");
        let projects = tmp.mkdir("projects");
        let sid = "00000000-0000-4000-8000-000000000001";
        let archived = tmp.write(
            &format!(".codex/archived_sessions/rollout-2026-01-01T00-00-00-{sid}.jsonl.zst"),
            "zst",
        );
        let env = HashMap::new();

        let found_archived =
            resolve_session_path("codex", sid, None, &projects, Some(&tmp.0), &env).unwrap();
        assert_eq!(found_archived, fs::canonicalize(&archived).unwrap());

        let active_zst = tmp.write(
            &format!(".codex/sessions/2026/01/02/rollout-2026-01-02T00-00-00-{sid}.jsonl.zst"),
            "zst",
        );
        let found_active_zst =
            resolve_session_path("codex", sid, None, &projects, Some(&tmp.0), &env).unwrap();
        assert_eq!(found_active_zst, fs::canonicalize(&active_zst).unwrap());

        let active_plain = tmp.write(
            &format!(".codex/sessions/2026/01/02/rollout-2026-01-02T00-00-00-{sid}.jsonl"),
            "{}\n",
        );
        let found_plain =
            resolve_session_path("codex", sid, None, &projects, Some(&tmp.0), &env).unwrap();
        assert_eq!(found_plain, fs::canonicalize(&active_plain).unwrap());

        // Must not match a trailing UUID segment as if it were the full session ID
        assert!(resolve_session_path(
            "codex",
            "000000000001",
            None,
            &projects,
            Some(&tmp.0),
            &env
        )
        .is_none());
    }

    #[test]
    fn resolves_antigravity_session_root_directory_and_rejects_symlinks() {
        let tmp = TempDir::new("antigravity");
        let projects = tmp.mkdir("projects");
        let sid = "11111111-1111-4111-8111-111111111111";
        let dir = tmp.mkdir(&format!(".gemini/antigravity-cli/brain/{sid}"));
        tmp.write(
            &format!(".gemini/antigravity-cli/brain/{sid}/.system_generated/logs/transcript.jsonl"),
            "{}\n",
        );
        let env = HashMap::new();

        let found =
            resolve_session_path("antigravity", sid, None, &projects, Some(&tmp.0), &env).unwrap();
        assert_eq!(found, fs::canonicalize(&dir).unwrap());

        #[cfg(unix)]
        {
            let target = tmp.mkdir("elsewhere");
            let link = tmp.0.join(".gemini/antigravity-cli/brain/symlink-session");
            std::os::unix::fs::symlink(&target, &link).unwrap();
            assert!(resolve_session_path(
                "antigravity",
                "symlink-session",
                None,
                &projects,
                Some(&tmp.0),
                &env
            )
            .is_none());
        }
    }

    #[test]
    fn resolves_kimi_session_root_from_index_and_directory_fallback() {
        let tmp = TempDir::new("kimi");
        let projects = tmp.mkdir("projects");
        let indexed_dir = tmp.mkdir(".kimi-code/sessions/wd_demo/session_aaa");
        let fallback_dir = tmp.mkdir(".kimi-code/sessions/wd_demo/session_bbb");
        let escaped_dir = tmp.mkdir("escaped/session_ccc");
        tmp.write(
            ".kimi-code/session_index.jsonl",
            &format!(
                "{{\"sessionId\":\"session_aaa\",\"sessionDir\":\"{}\"}}\n{{\"sessionId\":\"session_ccc\",\"sessionDir\":\"{}\"}}\n",
                indexed_dir.display(),
                escaped_dir.display()
            ),
        );
        let env = HashMap::new();

        let from_index = resolve_session_path(
            "kimi",
            "session_aaa",
            None,
            &projects,
            Some(&tmp.0),
            &env,
        )
        .unwrap();
        assert_eq!(from_index, fs::canonicalize(&indexed_dir).unwrap());

        let from_fallback = resolve_session_path(
            "kimi",
            "session_bbb",
            None,
            &projects,
            Some(&tmp.0),
            &env,
        )
        .unwrap();
        assert_eq!(from_fallback, fs::canonicalize(&fallback_dir).unwrap());

        assert!(resolve_session_path(
            "kimi",
            "session_ccc",
            None,
            &projects,
            Some(&tmp.0),
            &env
        )
        .is_none());
    }

    #[test]
    fn resolves_pi_by_filename_and_header_and_opencode_json_and_rejects_plugins() {
        let tmp = TempDir::new("pi-opencode");
        let projects = tmp.mkdir("projects");
        let pi_by_name = tmp.write(
            ".pi/agent/sessions/demo/2026-01-01T00-00-00Z_pi-id-1.jsonl",
            "{\"type\":\"session\",\"id\":\"pi-id-1\"}\n",
        );
        let pi_by_header = tmp.write(
            ".pi/agent/sessions/demo/custom-name.jsonl",
            "{\"type\":\"session\",\"id\":\"pi-id-2\"}\n",
        );
        let opencode_file = tmp.write(
            ".local/share/opencode/storage/session/proj/ses_demo.json",
            "{}",
        );
        let env = HashMap::new();

        assert_eq!(
            resolve_session_path("pi", "pi-id-1", None, &projects, Some(&tmp.0), &env).unwrap(),
            fs::canonicalize(&pi_by_name).unwrap()
        );
        assert_eq!(
            resolve_session_path("pi", "pi-id-2", None, &projects, Some(&tmp.0), &env).unwrap(),
            fs::canonicalize(&pi_by_header).unwrap()
        );
        assert!(resolve_session_path("pi", "id-1", None, &projects, Some(&tmp.0), &env).is_none());
        assert_eq!(
            resolve_session_path("opencode", "ses_demo", None, &projects, Some(&tmp.0), &env)
                .unwrap(),
            fs::canonicalize(&opencode_file).unwrap()
        );
        assert!(resolve_session_path(
            "opencode",
            "ses_sqlite_only",
            None,
            &projects,
            Some(&tmp.0),
            &env
        )
        .is_none());
        assert!(resolve_session_path(
            "plugin.custom",
            "anything",
            None,
            &projects,
            Some(&tmp.0),
            &env
        )
        .is_none());
    }
}
