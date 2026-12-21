//! Lightweight on-disk authentication fingerprint tracking for built-in agent harnesses.
//!
//! Computes non-secret SHA-256 digests from account identity fields and session markers so Helm
//! can notice terminal account switches without spawning background subprocesses, reading
//! macOS Keychain directly, or surfacing raw credentials/PII anywhere.

use std::collections::HashMap;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;

use base64::Engine as _;
use serde_json::Value;
use sha2::{Digest, Sha256};

pub const TRACKED_HARNESSES: [&str; 3] = ["antigravity", "codex", "claude"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StampRead {
    Stable(String),
    /// A credential file is temporarily unreadable or half-written (e.g. non-atomic save).
    /// Keep the previous stamp until the file settles to avoid false switch events.
    Transient,
}

#[derive(Default)]
struct HarnessAuthState {
    disk_stamp: Option<String>,
    verified_hashes: HashMap<&'static str, String>,
    generation: u64,
}

pub struct AuthTracker {
    states: Mutex<HashMap<String, HarnessAuthState>>,
}

impl Default for AuthTracker {
    fn default() -> Self {
        Self {
            states: Mutex::new(HashMap::new()),
        }
    }
}

impl AuthTracker {
    pub fn new(base_env: &HashMap<String, String>, claude_root: &Path) -> Self {
        let tracker = Self::default();
        tracker.seed_baselines(base_env, claude_root);
        tracker
    }

    pub fn seed_baselines(&self, base_env: &HashMap<String, String>, claude_root: &Path) {
        let mut states = self.states.lock().unwrap();
        for harness in TRACKED_HARNESSES {
            if let StampRead::Stable(stamp) = compute_disk_stamp(harness, base_env, claude_root) {
                states.entry(harness.to_string()).or_default().disk_stamp = Some(stamp);
            }
        }
    }

    pub fn generation(&self, harness: &str) -> u64 {
        self.states
            .lock()
            .unwrap()
            .get(harness)
            .map_or(0, |s| s.generation)
    }

    pub fn verified_account_hash(&self, harness: &str, source: &'static str) -> Option<String> {
        self.states
            .lock()
            .unwrap()
            .get(harness)
            .and_then(|s| s.verified_hashes.get(source).cloned())
    }

    /// Checks on-disk auth metadata for one harness. Returns `Some(new_generation)` only when
    /// the fingerprint actually changed from an established baseline.
    pub fn poll_disk_for(
        &self,
        harness: &str,
        base_env: &HashMap<String, String>,
        claude_root: &Path,
    ) -> Option<u64> {
        if !TRACKED_HARNESSES.contains(&harness) {
            return None;
        }
        let StampRead::Stable(stamp) = compute_disk_stamp(harness, base_env, claude_root) else {
            return None;
        };
        let mut states = self.states.lock().unwrap();
        let entry = states.entry(harness.to_string()).or_default();
        match &entry.disk_stamp {
            None => {
                entry.disk_stamp = Some(stamp);
                None
            }
            Some(previous) if previous == &stamp => None,
            Some(_) => {
                entry.disk_stamp = Some(stamp);
                // Clear CLI-verified baselines so the first verification after a disk-detected
                // switch records the new account cleanly without double-bumping generation.
                entry.verified_hashes.clear();
                entry.generation += 1;
                Some(entry.generation)
            }
        }
    }

    pub fn poll_all_disk(
        &self,
        base_env: &HashMap<String, String>,
        claude_root: &Path,
    ) -> Vec<(&'static str, u64)> {
        let mut changed = Vec::new();
        for harness in TRACKED_HARNESSES {
            if let Some(generation) = self.poll_disk_for(harness, base_env, claude_root) {
                changed.push((harness, generation));
            }
        }
        changed
    }

    /// Records a CLI-verified account identity digest under a source-specific key
    /// (e.g. `"agy_login_status"`, `"codex_rate_limits"`). The first observation per source
    /// establishes its baseline silently; subsequent mismatches bump generation so Keychain-only
    /// switches are detected too.
    pub fn observe_verified_account(
        &self,
        harness: &str,
        source: &'static str,
        account_hash: String,
    ) -> Option<u64> {
        let mut states = self.states.lock().unwrap();
        let entry = states.entry(harness.to_string()).or_default();
        match entry.verified_hashes.get(source) {
            None => {
                entry.verified_hashes.insert(source, account_hash);
                None
            }
            Some(previous) if previous == &account_hash => None,
            Some(_) => {
                entry.verified_hashes.insert(source, account_hash);
                entry.generation += 1;
                Some(entry.generation)
            }
        }
    }

    /// Seeds a baseline digest only when the harness is still on `expected_gen` and has no
    /// baseline recorded for `source` yet, preventing a slow background probe from poisoning a
    /// newer auth generation.
    pub fn seed_verified_account_if_gen(
        &self,
        harness: &str,
        source: &'static str,
        expected_gen: u64,
        account_hash: String,
    ) {
        let mut states = self.states.lock().unwrap();
        let entry = states.entry(harness.to_string()).or_default();
        if entry.generation == expected_gen && !entry.verified_hashes.contains_key(source) {
            entry.verified_hashes.insert(source, account_hash);
        }
    }
}

pub fn hash_identity(namespace: &str, value: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(namespace.as_bytes());
    hasher.update(b":");
    hasher.update(value.as_bytes());
    hex_digest(hasher)
}

fn hex_digest(hasher: Sha256) -> String {
    let bytes = hasher.finalize();
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

fn resolve_home(base_env: &HashMap<String, String>) -> Option<PathBuf> {
    base_env
        .get("HOME")
        .map(String::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(dirs::home_dir)
}

fn resolve_codex_home(base_env: &HashMap<String, String>, home: &Path) -> PathBuf {
    base_env
        .get("CODEX_HOME")
        .map(String::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .unwrap_or_else(|| home.join(".codex"))
}

pub fn compute_disk_stamp(
    harness: &str,
    base_env: &HashMap<String, String>,
    claude_root: &Path,
) -> StampRead {
    let Some(home) = resolve_home(base_env) else {
        return StampRead::Transient;
    };
    match harness {
        "antigravity" => antigravity_stamp(&home),
        "codex" => codex_stamp(&resolve_codex_home(base_env, &home)),
        "claude" => claude_stamp(&home, claude_root),
        _ => StampRead::Transient,
    }
}

enum JsonFileRead {
    Missing,
    Parsed(Value),
    Invalid,
    Unreadable,
}

fn read_json_file(path: &Path) -> JsonFileRead {
    match fs::read(path) {
        Ok(bytes) => match serde_json::from_slice::<Value>(&bytes) {
            Ok(value) => JsonFileRead::Parsed(value),
            Err(_) => JsonFileRead::Invalid,
        },
        Err(error) if error.kind() == ErrorKind::NotFound => JsonFileRead::Missing,
        Err(_) => JsonFileRead::Unreadable,
    }
}

fn feed_file_meta(hasher: &mut Sha256, label: &str, path: &Path) -> bool {
    hasher.update(label.as_bytes());
    hasher.update(b":");
    match fs::metadata(path) {
        Ok(meta) => {
            hasher.update(b"present:");
            hasher.update(meta.len().to_le_bytes());
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                hasher.update(meta.ino().to_le_bytes());
            }
            if let Ok(modified) = meta.modified() {
                if let Ok(since_epoch) = modified.duration_since(UNIX_EPOCH) {
                    hasher.update(since_epoch.as_secs().to_le_bytes());
                    hasher.update(since_epoch.subsec_nanos().to_le_bytes());
                }
            }
            true
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {
            hasher.update(b"missing");
            false
        }
        Err(_) => {
            hasher.update(b"error");
            false
        }
    }
}

fn feed_opt_str(hasher: &mut Sha256, label: &str, value: Option<&str>) {
    hasher.update(label.as_bytes());
    hasher.update(b"=");
    if let Some(text) = value {
        hasher.update(text.as_bytes());
    }
    hasher.update(b"\0");
}

fn antigravity_stamp(home: &Path) -> StampRead {
    let mut hasher = Sha256::new();
    hasher.update(b"antigravity:v1\0");

    // `agy login` / `agy logout` updates/recreates this marker file at the moment of switch.
    let unified_session = home.join(".gemini/antigravity-unified-session");
    let has_unified_session = feed_file_meta(&mut hasher, "unified_session", &unified_session);

    // Fallback/file-backed token store: hash account identity fields only (ignoring rotating access tokens).
    let token_file = home.join(".gemini/antigravity-cli/antigravity-oauth-token-unified");
    match read_json_file(&token_file) {
        JsonFileRead::Missing => {
            hasher.update(b"token_file:missing\0");
        }
        JsonFileRead::Parsed(value) => {
            hasher.update(b"token_file:json\0");
            feed_opt_str(&mut hasher, "email", value["id_token_email"].as_str());
            feed_opt_str(&mut hasher, "auth_method", value["auth_method"].as_str());
            feed_opt_str(
                &mut hasher,
                "unified",
                value["unified"].as_bool().map(|v| if v { "1" } else { "0" }),
            );
        }
        JsonFileRead::Invalid => {
            if !has_unified_session {
                // Non-JSON opaque token fallback or mid-write file.
                let _ = feed_file_meta(&mut hasher, "token_file_raw", &token_file);
            }
        }
        JsonFileRead::Unreadable => return StampRead::Transient,
    }

    // Legacy Google account selector file if present.
    let google_accounts = home.join(".gemini/google_accounts.json");
    if let JsonFileRead::Parsed(value) = read_json_file(&google_accounts) {
        feed_opt_str(&mut hasher, "google_active", value["active"].as_str());
    }

    StampRead::Stable(hex_digest(hasher))
}

fn decode_jwt_payload(jwt: &str) -> Option<Value> {
    let mut parts = jwt.split('.');
    let _header = parts.next()?;
    let payload = parts.next()?;
    let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload)
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(payload))
        .ok()?;
    serde_json::from_slice(&decoded).ok()
}

fn codex_stamp(codex_home: &Path) -> StampRead {
    let mut hasher = Sha256::new();
    hasher.update(b"codex:v1\0");

    let auth_path = codex_home.join("auth.json");
    match read_json_file(&auth_path) {
        JsonFileRead::Missing => {
            hasher.update(b"auth:missing\0");
        }
        JsonFileRead::Invalid | JsonFileRead::Unreadable => {
            return StampRead::Transient;
        }
        JsonFileRead::Parsed(value) => {
            hasher.update(b"auth:present\0");
            feed_opt_str(&mut hasher, "auth_mode", value["auth_mode"].as_str());
            feed_opt_str(
                &mut hasher,
                "account_id",
                value["tokens"]["account_id"].as_str(),
            );
            // Hash API key directly into the digest when present (never retained in plaintext).
            feed_opt_str(&mut hasher, "api_key", value["OPENAI_API_KEY"].as_str());
            // Extract stable account claims from id_token JWT, ignoring rotating access_token/last_refresh.
            if let Some(claims) = value["tokens"]["id_token"]
                .as_str()
                .and_then(decode_jwt_payload)
            {
                feed_opt_str(&mut hasher, "jwt_sub", claims["sub"].as_str());
                feed_opt_str(&mut hasher, "jwt_email", claims["email"].as_str());
                let auth_ns = &claims["https://api.openai.com/auth"];
                feed_opt_str(
                    &mut hasher,
                    "chatgpt_account_id",
                    auth_ns["chatgpt_account_id"].as_str(),
                );
                feed_opt_str(
                    &mut hasher,
                    "chatgpt_user_id",
                    auth_ns["chatgpt_user_id"].as_str(),
                );
            }
        }
    }

    StampRead::Stable(hex_digest(hasher))
}

fn claude_stamp(home: &Path, claude_root: &Path) -> StampRead {
    let mut hasher = Sha256::new();
    hasher.update(b"claude:v1\0");

    let default_root = home.join(".claude");
    let config_paths: Vec<PathBuf> = if claude_root == default_root {
        vec![home.join(".claude.json")]
    } else {
        vec![claude_root.join(".claude.json"), home.join(".claude.json")]
    };

    for (idx, path) in config_paths.iter().enumerate() {
        let prefix = format!("cfg{idx}");
        match read_json_file(path) {
            JsonFileRead::Missing => {
                hasher.update(prefix.as_bytes());
                hasher.update(b":missing\0");
            }
            JsonFileRead::Invalid | JsonFileRead::Unreadable => {
                return StampRead::Transient;
            }
            JsonFileRead::Parsed(value) => {
                hasher.update(prefix.as_bytes());
                hasher.update(b":present\0");
                let oauth = &value["oauthAccount"];
                feed_opt_str(&mut hasher, "account_uuid", oauth["accountUuid"].as_str());
                feed_opt_str(&mut hasher, "org_uuid", oauth["organizationUuid"].as_str());
                feed_opt_str(&mut hasher, "email", oauth["emailAddress"].as_str());
                feed_opt_str(&mut hasher, "user_id", value["userID"].as_str());
            }
        }
    }

    let creds_path = claude_root.join(".credentials.json");
    match read_json_file(&creds_path) {
        JsonFileRead::Missing => {
            hasher.update(b"creds:missing\0");
        }
        JsonFileRead::Invalid | JsonFileRead::Unreadable => {
            return StampRead::Transient;
        }
        JsonFileRead::Parsed(value) => {
            hasher.update(b"creds:present\0");
            let oauth = &value["claudeAiOauth"];
            feed_opt_str(
                &mut hasher,
                "subscription",
                oauth["subscriptionType"].as_str(),
            );
            feed_opt_str(&mut hasher, "tier", oauth["rateLimitTier"].as_str());
            // Notice presence of OAuth credentials without tracking rotating accessToken/expiresAt.
            feed_opt_str(
                &mut hasher,
                "has_oauth",
                oauth.as_object().map(|_| "1"),
            );
        }
    }

    StampRead::Stable(hex_digest(hasher))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp_home(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "helm-auth-watch-{name}-{}",
            crate::history::new_uuid_v4()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn base_env(home: &Path) -> HashMap<String, String> {
        HashMap::from([("HOME".to_string(), home.to_string_lossy().into_owned())])
    }

    fn make_jwt(payload: Value) -> String {
        let header = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(r#"{"alg":"none"}"#);
        let body = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(serde_json::to_vec(&payload).unwrap());
        format!("{header}.{body}.sig")
    }

    #[test]
    fn antigravity_detects_account_switch_but_ignores_same_account_token_refresh() {
        let home = temp_home("agy");
        let env = base_env(&home);
        let claude_root = home.join(".claude");
        let token_path = home.join(".gemini/antigravity-cli/antigravity-oauth-token-unified");
        let session_marker = home.join(".gemini/antigravity-unified-session");
        fs::create_dir_all(token_path.parent().unwrap()).unwrap();
        fs::write(
            &token_path,
            serde_json::to_vec(&json!({
                "token": {"access_token": "tok-1"},
                "auth_method": "consumer",
                "unified": true,
                "id_token_email": "alice@example.com"
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(&session_marker, b"").unwrap();

        let tracker = AuthTracker::new(&env, &claude_root);
        assert_eq!(tracker.generation("antigravity"), 0);
        assert_eq!(tracker.poll_disk_for("antigravity", &env, &claude_root), None);

        // Routine access-token refresh for the same account must not bump generation.
        fs::write(
            &token_path,
            serde_json::to_vec(&json!({
                "token": {"access_token": "tok-2-refreshed"},
                "auth_method": "consumer",
                "unified": true,
                "id_token_email": "alice@example.com"
            }))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(tracker.poll_disk_for("antigravity", &env, &claude_root), None);

        // Switching to another email in token store bumps generation.
        fs::write(
            &token_path,
            serde_json::to_vec(&json!({
                "token": {"access_token": "tok-3"},
                "auth_method": "consumer",
                "unified": true,
                "id_token_email": "bob@example.com"
            }))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(tracker.poll_disk_for("antigravity", &env, &claude_root), Some(1));
        assert_eq!(tracker.poll_disk_for("antigravity", &env, &claude_root), None);

        // Recreating/removing the unified session marker (Keychain login/logout) bumps generation.
        fs::remove_file(&session_marker).unwrap();
        assert_eq!(tracker.poll_disk_for("antigravity", &env, &claude_root), Some(2));
        fs::write(&session_marker, b"").unwrap();
        assert_eq!(tracker.poll_disk_for("antigravity", &env, &claude_root), Some(3));

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn codex_detects_account_switch_ignores_token_rotation_and_skips_partial_writes() {
        let home = temp_home("codex");
        let env = base_env(&home);
        let claude_root = home.join(".claude");
        let auth_path = home.join(".codex/auth.json");
        fs::create_dir_all(auth_path.parent().unwrap()).unwrap();

        let write_auth = |account_id: &str, email: &str, access: &str, refresh_ts: &str| {
            let id_token = make_jwt(json!({
                "sub": format!("sub-{account_id}"),
                "email": email,
                "https://api.openai.com/auth": {
                    "chatgpt_account_id": account_id
                }
            }));
            fs::write(
                &auth_path,
                serde_json::to_vec(&json!({
                    "auth_mode": "chatgpt",
                    "OPENAI_API_KEY": null,
                    "tokens": {
                        "account_id": account_id,
                        "id_token": id_token,
                        "access_token": access,
                        "refresh_token": "rt-1"
                    },
                    "last_refresh": refresh_ts
                }))
                .unwrap(),
            )
            .unwrap();
        };

        write_auth("acct-1", "one@example.com", "acc-1", "2026-12-21T10:00:00Z");
        let tracker = AuthTracker::new(&env, &claude_root);
        assert_eq!(tracker.poll_disk_for("codex", &env, &claude_root), None);

        // Same account rotating access_token and last_refresh must not trigger a switch.
        write_auth("acct-1", "one@example.com", "acc-2-rotated", "2026-12-21T11:00:00Z");
        assert_eq!(tracker.poll_disk_for("codex", &env, &claude_root), None);

        // Half-written JSON is treated as transient without false bump.
        fs::write(&auth_path, b"{\"auth_mode\":").unwrap();
        assert_eq!(tracker.poll_disk_for("codex", &env, &claude_root), None);

        // Switching to a second account triggers generation bump.
        write_auth("acct-2", "two@example.com", "acc-3", "2026-12-21T12:00:00Z");
        assert_eq!(tracker.poll_disk_for("codex", &env, &claude_root), Some(1));

        // Logout (deleting auth.json) triggers bump.
        fs::remove_file(&auth_path).unwrap();
        assert_eq!(tracker.poll_disk_for("codex", &env, &claude_root), Some(2));

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn claude_detects_oauth_account_switch_and_ignores_unrelated_config_edits() {
        let home = temp_home("claude");
        let env = base_env(&home);
        let claude_root = home.join(".claude");
        let cfg = home.join(".claude.json");
        fs::write(
            &cfg,
            serde_json::to_vec(&json!({
                "numStartups": 1,
                "userID": "u1",
                "oauthAccount": {
                    "accountUuid": "acc-a",
                    "organizationUuid": "org-a",
                    "emailAddress": "a@example.com"
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let tracker = AuthTracker::new(&env, &claude_root);
        assert_eq!(tracker.poll_disk_for("claude", &env, &claude_root), None);

        // Updating numStartups must not trigger an auth switch.
        fs::write(
            &cfg,
            serde_json::to_vec(&json!({
                "numStartups": 99,
                "userID": "u1",
                "oauthAccount": {
                    "accountUuid": "acc-a",
                    "organizationUuid": "org-a",
                    "emailAddress": "a@example.com"
                }
            }))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(tracker.poll_disk_for("claude", &env, &claude_root), None);

        // Switching oauthAccount bumps generation.
        fs::write(
            &cfg,
            serde_json::to_vec(&json!({
                "numStartups": 100,
                "userID": "u2",
                "oauthAccount": {
                    "accountUuid": "acc-b",
                    "organizationUuid": "org-b",
                    "emailAddress": "b@example.com"
                }
            }))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(tracker.poll_disk_for("claude", &env, &claude_root), Some(1));

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn verified_account_hash_sets_baseline_silently_and_bumps_on_change() {
        let tracker = AuthTracker::default();
        let h1 = hash_identity("antigravity", "account-one");
        let h2 = hash_identity("antigravity", "account-two");
        assert_eq!(
            tracker.observe_verified_account("antigravity", "agy_login_status", h1.clone()),
            None
        );
        assert_eq!(tracker.generation("antigravity"), 0);
        assert_eq!(
            tracker.observe_verified_account("antigravity", "agy_login_status", h1),
            None
        );
        assert_eq!(
            tracker.observe_verified_account("antigravity", "agy_login_status", h2.clone()),
            Some(1)
        );
        assert_eq!(tracker.generation("antigravity"), 1);
        assert_eq!(
            tracker.observe_verified_account("antigravity", "agy_login_status", h2),
            None
        );
    }
}
