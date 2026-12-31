use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, SystemTime};

use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter};
use tokio::io::AsyncReadExt;
use tokio::process::Command;

use crate::harness::HarnessModelCapability;

const COMMAND_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_OUTPUT_BYTES: u64 = 4 * 1024 * 1024;
const DEBOUNCE: Duration = Duration::from_millis(250);
const RESCAN_INTERVAL: Duration = Duration::from_secs(2);
const MAX_PROJECT_WATCHES: usize = 24;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum CatalogHarness {
    Kimi,
    Pi,
    OpenCode,
}

impl CatalogHarness {
    pub(crate) fn from_id(id: &str) -> Option<Self> {
        match id {
            "kimi" => Some(Self::Kimi),
            "pi" => Some(Self::Pi),
            "opencode" => Some(Self::OpenCode),
            _ => None,
        }
    }

    fn id(self) -> &'static str {
        match self {
            Self::Kimi => "kimi",
            Self::Pi => "pi",
            Self::OpenCode => "opencode",
        }
    }

    pub(crate) fn project_scoped(self) -> bool {
        self != Self::Kimi
    }

    fn args(self) -> &'static [&'static str] {
        match self {
            Self::Kimi => &["provider", "list", "--json"],
            Self::Pi => &["--list-models", "--no-extensions"],
            Self::OpenCode => &["models"],
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HarnessCatalog {
    models: Vec<HarnessModelCapability>,
    #[serde(skip_serializing_if = "Option::is_none")]
    default_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    default_model: Option<String>,
}

impl HarnessCatalog {
    pub(crate) fn with_models(models: Vec<HarnessModelCapability>) -> Self {
        Self {
            models,
            default_mode: None,
            default_model: None,
        }
    }
}

pub(crate) async fn discover(
    harness: CatalogHarness,
    bin: &Path,
    cwd: &Path,
    env: &HashMap<String, String>,
    kimi_config: Option<&Path>,
) -> Option<HarnessCatalog> {
    let mut child = Command::new(bin)
        .args(harness.args())
        .current_dir(cwd)
        .env_clear()
        .envs(env)
        .env("NO_COLOR", "1")
        .env("FORCE_COLOR", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .ok()?;
    let stdout = child.stdout.take()?.take(MAX_OUTPUT_BYTES + 1);
    let (status, bytes) = tokio::time::timeout(COMMAND_TIMEOUT, async move {
        tokio::try_join!(child.wait(), async move {
            let mut bytes = Vec::new();
            let mut stdout = stdout;
            stdout.read_to_end(&mut bytes).await?;
            Ok(bytes)
        })
    })
    .await
    .ok()?
    .ok()?;
    if !status.success() || bytes.len() as u64 > MAX_OUTPUT_BYTES {
        return None;
    }
    let stdout = std::str::from_utf8(&bytes).ok()?;
    let models = match harness {
        CatalogHarness::Kimi => parse_kimi_models(stdout),
        CatalogHarness::Pi => parse_pi_models(stdout),
        CatalogHarness::OpenCode => parse_opencode_models(stdout),
    }?;
    let mut catalog = HarnessCatalog::with_models(models);
    if harness == CatalogHarness::Kimi {
        if let Some(path) = kimi_config {
            let defaults = read_kimi_defaults(path).await;
            catalog.default_mode = defaults.permission_mode().map(str::to_owned);
            catalog.default_model = defaults.default_model.filter(|id| model_id(id));
        }
    }
    Some(catalog)
}

fn model_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 256
        && !value.contains("//")
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value.bytes().all(|byte| {
            byte.is_ascii_alphanumeric()
                || matches!(byte, b'-' | b'_' | b'.' | b'/' | b':' | b'+' | b'@')
        })
}

fn model_name(value: &str) -> Option<&str> {
    let name = value.trim();
    (!name.is_empty()
        && name.len() <= 256
        && !name.contains("://")
        && !name.chars().any(char::is_control))
    .then_some(name)
}

fn thinking_effort(value: &str) -> bool {
    matches!(
        value,
        "none" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra"
    )
}

fn parse_kimi_models(stdout: &str) -> Option<Vec<HarnessModelCapability>> {
    // The sibling `providers` table can contain credentials. Only read the known model fields.
    #[derive(Deserialize)]
    struct Response {
        models: serde_json::Map<String, Value>,
    }
    let Response { models } = serde_json::from_str(stdout).ok()?;
    let declared_empty = models.is_empty();
    let models: Vec<_> = models
        .into_iter()
        .filter_map(|(id, fields)| {
            if !model_id(&id) || !fields.is_object() {
                return None;
            }
            let field = |snake: &str, camel: &str| {
                fields
                    .get("overrides")
                    .and_then(|value| value.get(snake).or_else(|| value.get(camel)))
                    .or_else(|| fields.get(snake).or_else(|| fields.get(camel)))
            };
            let name = field("display_name", "displayName")
                .and_then(Value::as_str)
                .and_then(model_name)
                .or_else(|| {
                    fields
                        .get("model")
                        .and_then(Value::as_str)
                        .filter(|name| model_id(name))
                })
                .unwrap_or(&id)
                .to_owned();
            let mut thought_levels = Vec::new();
            if let Some(efforts) =
                field("support_efforts", "supportEfforts").and_then(Value::as_array)
            {
                for effort in efforts
                    .iter()
                    .filter_map(Value::as_str)
                    .filter(|effort| thinking_effort(effort))
                {
                    if !thought_levels.iter().any(|seen| seen == effort) {
                        thought_levels.push(effort.to_owned());
                    }
                }
            }
            let default_effort = field("default_effort", "defaultEffort")
                .and_then(Value::as_str)
                .filter(|effort| thought_levels.iter().any(|level| level == effort))
                .map(str::to_owned);
            let supports_fast = field("supports_fast", "supportsFast")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            Some(HarnessModelCapability {
                id,
                name,
                thought_levels,
                default_effort,
                supports_fast,
            })
        })
        .collect();
    (declared_empty || !models.is_empty()).then_some(models)
}

fn unannotated_model(id: String, name: String) -> HarnessModelCapability {
    HarnessModelCapability {
        id,
        name,
        thought_levels: Vec::new(),
        default_effort: None,
        supports_fast: false,
    }
}

fn parse_pi_models(stdout: &str) -> Option<Vec<HarnessModelCapability>> {
    let mut lines = stdout.lines();
    let mut found_header = false;
    for line in lines.by_ref() {
        if line.trim_start().starts_with("No models available") {
            return Some(Vec::new());
        }
        if line.split_whitespace().take(2).eq(["provider", "model"]) {
            found_header = true;
            break;
        }
    }
    if !found_header {
        return None;
    }
    let mut seen = HashSet::new();
    let mut models = Vec::new();
    let mut found_rows = false;
    for line in lines.filter(|line| !line.trim().is_empty()) {
        found_rows = true;
        let mut columns = line.split_whitespace();
        let (Some(provider), Some(model)) = (columns.next(), columns.next()) else {
            continue;
        };
        if columns.next().is_none()
            || !model_id(provider)
            || !model_id(model)
            || provider.contains([':', '/'])
        {
            continue;
        }
        // pi-acp config values use a colon even when the CLI presents provider and ID separately.
        let id = format!("{provider}:{model}");
        if seen.insert(id.clone()) {
            models.push(unannotated_model(id, model.to_owned()));
        }
    }
    (!found_rows || !models.is_empty()).then_some(models)
}

fn parse_opencode_models(stdout: &str) -> Option<Vec<HarnessModelCapability>> {
    let mut seen = HashSet::new();
    let models: Vec<_> = stdout
        .lines()
        .map(str::trim)
        .filter_map(|id| {
            let (provider, model) = id.split_once('/')?;
            (model_id(id) && model_id(provider) && model_id(model) && seen.insert(id))
                .then(|| unannotated_model(id.to_owned(), id.to_owned()))
        })
        .collect();
    (stdout.trim().is_empty() || !models.is_empty()).then_some(models)
}

#[derive(Default, Deserialize)]
struct KimiDefaults {
    default_permission_mode: Option<String>,
    default_model: Option<String>,
}

impl KimiDefaults {
    fn permission_mode(&self) -> Option<&str> {
        match self.default_permission_mode.as_deref() {
            Some("manual") => Some("default"),
            Some(mode @ ("auto" | "yolo")) => Some(mode),
            _ => None,
        }
    }
}

async fn read_kimi_defaults(path: &Path) -> KimiDefaults {
    let Ok(file) = tokio::fs::File::open(path).await else {
        return KimiDefaults::default();
    };
    let mut contents = String::new();
    if file
        .take(MAX_OUTPUT_BYTES + 1)
        .read_to_string(&mut contents)
        .await
        .is_ok()
        && contents.len() as u64 <= MAX_OUTPUT_BYTES
    {
        return toml::from_str(&contents).unwrap_or_default();
    }
    KimiDefaults::default()
}

fn env_path(env: &HashMap<String, String>, key: &str, cwd: &Path) -> Option<PathBuf> {
    env.get(key)
        .filter(|value| !value.is_empty())
        .map(|value| cwd.join(value))
}

fn config_files(root: &Path, names: &[&str]) -> Vec<PathBuf> {
    names.iter().map(|name| root.join(name)).collect()
}

pub(crate) struct ConfigPaths {
    global: Vec<PathBuf>,
    project: Vec<PathBuf>,
}

impl ConfigPaths {
    pub(crate) fn new(
        harness: CatalogHarness,
        env: &HashMap<String, String>,
        home: &Path,
        cwd: &Path,
    ) -> Self {
        match harness {
            CatalogHarness::Kimi => {
                let root =
                    env_path(env, "KIMI_CODE_HOME", cwd).unwrap_or_else(|| home.join(".kimi-code"));
                Self {
                    global: vec![root.join("config.toml")],
                    project: Vec::new(),
                }
            }
            CatalogHarness::Pi => {
                let root = env_path(env, "PI_CODING_AGENT_DIR", cwd)
                    .unwrap_or_else(|| home.join(".pi/agent"));
                let mut global =
                    config_files(&root, &["models.json", "settings.json", "auth.json"]);
                global.push(home.join(".pi/settings.json"));
                Self {
                    global,
                    project: vec![cwd.join(".pi/settings.json")],
                }
            }
            CatalogHarness::OpenCode => {
                let config_root =
                    env_path(env, "XDG_CONFIG_HOME", home).unwrap_or_else(|| home.join(".config"));
                let data_root = env_path(env, "XDG_DATA_HOME", home)
                    .unwrap_or_else(|| home.join(".local/share"));
                let json_names = ["opencode.json", "opencode.jsonc"];
                let mut global = config_files(
                    &config_root.join("opencode"),
                    &["config.json", "opencode.json", "opencode.jsonc"],
                );
                global.extend(config_files(&home.join(".opencode"), &json_names));
                global.extend(config_files(home, &json_names));
                global.push(data_root.join("opencode/auth.json"));
                if let Some(config_dir) = env_path(env, "OPENCODE_CONFIG_DIR", cwd) {
                    global.extend(config_files(&config_dir, &json_names));
                }
                if let Some(config) = env_path(env, "OPENCODE_CONFIG", cwd) {
                    global.push(config);
                }
                let mut project = Vec::new();
                if !env
                    .get("OPENCODE_DISABLE_PROJECT_CONFIG")
                    .is_some_and(|value| matches!(value.as_str(), "1" | "true"))
                {
                    let project_root = cwd
                        .ancestors()
                        .find(|ancestor| ancestor.join(".git").exists())
                        .unwrap_or(if cwd.starts_with(home) { home } else { cwd });
                    for ancestor in cwd.ancestors() {
                        project.extend(config_files(ancestor, &json_names));
                        project.extend(config_files(&ancestor.join(".opencode"), &json_names));
                        if ancestor == project_root {
                            break;
                        }
                    }
                }
                Self { global, project }
            }
        }
    }

    pub(crate) fn kimi_config(&self, harness: CatalogHarness) -> Option<&Path> {
        (harness == CatalogHarness::Kimi).then(|| self.global[0].as_path())
    }
}

#[derive(Clone, PartialEq, Eq, Serialize)]
struct CatalogChanged {
    harness: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    cwd: Option<String>,
}

#[derive(PartialEq, Eq)]
struct FileStamp {
    size: u64,
    modified: Option<SystemTime>,
    #[cfg(unix)]
    identity: (u64, u64, i64, i64),
}

fn file_stamp(path: &Path) -> Option<FileStamp> {
    let metadata = fs::metadata(path).ok()?;
    #[cfg(unix)]
    use std::os::unix::fs::MetadataExt;
    Some(FileStamp {
        size: metadata.len(),
        modified: metadata.modified().ok(),
        #[cfg(unix)]
        identity: (
            metadata.dev(),
            metadata.ino(),
            metadata.ctime(),
            metadata.ctime_nsec(),
        ),
    })
}

struct WatchedScope {
    key: CatalogChanged,
    files: HashMap<PathBuf, Option<FileStamp>>,
}

struct WatchState {
    watcher: RecommendedWatcher,
    directories: HashMap<PathBuf, DirectoryIdentity>,
    targets: Arc<RwLock<HashSet<PathBuf>>>,
    scopes: Vec<WatchedScope>,
}

#[cfg(unix)]
type DirectoryIdentity = (u64, u64);
#[cfg(not(unix))]
type DirectoryIdentity = Option<SystemTime>;

fn directory_identity(path: &Path) -> Option<DirectoryIdentity> {
    let metadata = fs::metadata(path).ok()?;
    if !metadata.is_dir() || path.parent().is_none() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Some((metadata.dev(), metadata.ino()))
    }
    #[cfg(not(unix))]
    {
        Some(metadata.created().ok())
    }
}

impl WatchState {
    fn track(&mut self, key: CatalogChanged, paths: &[PathBuf]) {
        if paths.is_empty() {
            return;
        }
        let mut files = self
            .scopes
            .iter()
            .position(|scope| scope.key == key)
            .map(|index| self.scopes.remove(index).files)
            .unwrap_or_default();
        files.retain(|path, _| paths.contains(path));
        for path in paths {
            files
                .entry(path.clone())
                .or_insert_with(|| file_stamp(path));
        }
        self.scopes.push(WatchedScope { key, files });
        if self
            .scopes
            .iter()
            .filter(|scope| scope.key.cwd.is_some())
            .count()
            > MAX_PROJECT_WATCHES
        {
            if let Some(index) = self.scopes.iter().position(|scope| scope.key.cwd.is_some()) {
                self.scopes.remove(index);
            }
        }
    }

    fn scan(&mut self) -> Vec<CatalogChanged> {
        self.refresh_directories();
        let mut changed = Vec::new();
        for scope in &mut self.scopes {
            let mut dirty = false;
            for (path, previous) in &mut scope.files {
                let current = file_stamp(path);
                if current != *previous {
                    *previous = current;
                    dirty = true;
                }
            }
            if dirty {
                changed.push(scope.key.clone());
            }
        }
        let global: HashSet<_> = changed
            .iter()
            .filter(|event| event.cwd.is_none())
            .map(|event| event.harness)
            .collect();
        changed.retain(|event| event.cwd.is_none() || !global.contains(event.harness));
        changed
    }

    fn refresh_directories(&mut self) {
        let mut directories = HashSet::new();
        let mut targets = HashSet::new();
        for scope in &self.scopes {
            for path in scope.files.keys() {
                // Watching the parent catches atomic replacement. When a config directory does
                // not exist yet, its closest existing ancestor catches the first creation.
                for file in [Some(path.clone()), fs::canonicalize(path).ok()]
                    .into_iter()
                    .flatten()
                {
                    if let Some(parent) = file
                        .parent()
                        .and_then(|path| path.ancestors().find(|p| p.is_dir()))
                    {
                        let canonical =
                            fs::canonicalize(parent).unwrap_or_else(|_| parent.to_path_buf());
                        targets.insert(canonical.join(file.strip_prefix(parent).unwrap_or(&file)));
                        if let Some(container) = canonical.parent() {
                            directories.insert(container.to_path_buf());
                        }
                        directories.insert(canonical);
                    }
                }
            }
        }
        *self.targets.write().unwrap() = targets;
        let directories: HashMap<_, _> = directories
            .into_iter()
            .filter_map(|directory| {
                directory_identity(&directory).map(|identity| (directory, identity))
            })
            .collect();
        if self.directories == directories {
            return;
        }
        let mut paths = self.watcher.paths_mut();
        for (directory, identity) in &self.directories {
            if directories.get(directory) != Some(identity) {
                let _ = paths.remove(directory);
            }
        }
        let mut active = HashMap::new();
        for (directory, identity) in directories {
            if self.directories.get(&directory) == Some(&identity)
                || paths.add(&directory, RecursiveMode::NonRecursive).is_ok()
            {
                active.insert(directory, identity);
            }
        }
        let _ = paths.commit();
        self.directories = active;
    }
}

#[derive(Default)]
pub(crate) struct CatalogWatch(Mutex<Option<Arc<Mutex<WatchState>>>>);

impl CatalogWatch {
    pub(crate) fn track(
        &self,
        app: &AppHandle,
        harness: CatalogHarness,
        cwd: Option<String>,
        paths: &ConfigPaths,
    ) {
        let mut state = self.0.lock().unwrap();
        if state.is_none() {
            let app = app.clone();
            *state = start_watcher(move |event| {
                let _ = app.emit("harness-catalog-changed", event);
            });
        }
        let Some(state) = state.as_ref() else { return };
        let mut state = state.lock().unwrap();
        let harness = harness.id();
        state.track(CatalogChanged { harness, cwd: None }, &paths.global);
        if let Some(cwd) = cwd {
            state.track(
                CatalogChanged {
                    harness,
                    cwd: Some(cwd),
                },
                &paths.project,
            );
        }
        state.refresh_directories();
    }

    pub(crate) fn stop(&self) {
        self.0.lock().unwrap().take();
    }
}

fn start_watcher(
    on_change: impl Fn(CatalogChanged) + Send + 'static,
) -> Option<Arc<Mutex<WatchState>>> {
    // A single queued wake-up is enough because each scan compares all tracked file metadata.
    let (send, mut receive) = tokio::sync::mpsc::channel(1);
    let targets = Arc::new(RwLock::new(HashSet::<PathBuf>::new()));
    let event_targets = targets.clone();
    let watcher = notify::recommended_watcher(move |event: notify::Result<Event>| {
        let relevant = match event {
            Ok(event) if !event.need_rescan() => {
                !matches!(event.kind, EventKind::Access(_))
                    && event.paths.iter().any(|path| {
                        event_targets
                            .read()
                            .unwrap()
                            .iter()
                            .any(|target| target.starts_with(path))
                    })
            }
            _ => true,
        };
        if relevant {
            let _ = send.try_send(());
        }
    })
    .ok()?;
    let state = Arc::new(Mutex::new(WatchState {
        watcher,
        directories: HashMap::new(),
        targets,
        scopes: Vec::new(),
    }));
    let weak = Arc::downgrade(&state);
    tauri::async_runtime::spawn(async move {
        // Native filesystem events can be delayed or coalesced under load, so a
        // low-frequency rescan of the tracked files guarantees eventual delivery.
        let mut rescan = tokio::time::interval(RESCAN_INTERVAL);
        rescan.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                message = receive.recv() => {
                    if message.is_none() { break; }
                    tokio::time::sleep(DEBOUNCE).await;
                    let _ = receive.try_recv();
                }
                _ = rescan.tick() => {}
            }
            let Some(state) = weak.upgrade() else { break };
            let changed = state.lock().unwrap().scan();
            for event in changed {
                on_change(event);
            }
        }
    });
    Some(state)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture(PathBuf);

    impl Fixture {
        fn new() -> Self {
            let root = std::env::temp_dir()
                .join(format!("helm-catalog-{}", crate::history::new_uuid_v4()));
            fs::create_dir(&root).unwrap();
            Self(root.canonicalize().unwrap())
        }

        #[cfg(unix)]
        fn cli(&self, script: &str) -> PathBuf {
            use std::os::unix::fs::PermissionsExt;
            let path = self.0.join("mock-cli");
            fs::write(&path, format!("#!/bin/sh\n{script}\n")).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
            path
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn kimi_provider_output_is_whitelisted_and_defaults_are_configured_locally() {
        let fixture = Fixture::new();
        let bin = fixture.cli(r#"
            [ "$*" = 'provider list --json' ] || exit 2
            printf '%s\n' 'mock stderr credential' >&2
            printf '%s\n' '{"providers":{"test":{"apiKey":"mock provider credential"}},"models":{"test/model":{"model":"base","displayName":"Example Model","supportEfforts":["low","high","mock model credential","high"],"defaultEffort":"high","apiKey":"mock model credential"},"alias":{"model":"base","overrides":{"display_name":"Custom Alias"},"capabilities":["thinking"]}}}'
        "#);
        let config = fixture.0.join("config.toml");
        fs::write(&config, "default_model = 'test/model'\ndefault_permission_mode = 'yolo'\n[providers.test]\napi_key = 'mock local credential'\n").unwrap();
        let result = discover(
            CatalogHarness::Kimi,
            &bin,
            &fixture.0,
            &HashMap::new(),
            Some(&config),
        )
        .await
        .unwrap();
        assert_eq!(
            serde_json::to_value(result).unwrap(),
            serde_json::json!({
                "models": [
                    {"id": "test/model", "name": "Example Model", "thoughtLevels": ["low", "high"], "defaultEffort": "high"},
                    {"id": "alias", "name": "Custom Alias", "thoughtLevels": []},
                ],
                "defaultMode": "yolo",
                "defaultModel": "test/model",
            })
        );

        fs::write(&config, "default_permission_mode = 'manual'").unwrap();
        assert_eq!(
            read_kimi_defaults(&config).await.permission_mode(),
            Some("default")
        );
        fs::write(&config, "default_permission_mode = 'bogus'").unwrap();
        assert_eq!(read_kimi_defaults(&config).await.permission_mode(), None);
        fs::write(&config, "default_permission_mode = ").unwrap();
        assert_eq!(read_kimi_defaults(&config).await.permission_mode(), None);

        let bin = fixture.cli(
            r#"printf '%s\n' '{"models":{}}'; printf '%s\n' 'mock stderr credential' >&2; exit 1"#,
        );
        assert!(discover(
            CatalogHarness::Kimi,
            &bin,
            &fixture.0,
            &HashMap::new(),
            Some(&config)
        )
        .await
        .is_none());
        assert!(parse_kimi_models(r#"{"models":{}}"#).unwrap().is_empty());
        assert!(parse_kimi_models(r#"{"providers":{}}"#).is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn pi_and_opencode_discovery_use_the_requested_project_and_acp_ids() {
        let fixture = Fixture::new();
        let project = fixture.0.join("project");
        fs::create_dir(&project).unwrap();
        let env = HashMap::from([(
            "EXPECTED_CWD".to_owned(),
            project.to_string_lossy().into_owned(),
        )]);
        let bin = fixture.cli(r#"
            [ "$(pwd)" = "$EXPECTED_CWD" ] || exit 2
            case "$*" in
              '--list-models --no-extensions')
                printf '%s\n' 'provider     model             context  max-out  thinking  images' \
                  'test         base-model        100K     20K      yes       no' \
                  'unknown      ?special          10K      1K       no        no' \
                  'other        variant:custom    100K     20K      no        yes'
                ;;
              'models')
                printf '%s\n' 'openrouter/vendor/base-model' 'test/variant:custom' 'openrouter/vendor/base-model'
                ;;
              *) exit 2 ;;
            esac
        "#);
        let pi = discover(CatalogHarness::Pi, &bin, &project, &env, None)
            .await
            .unwrap();
        assert_eq!(
            pi.models
                .iter()
                .map(|model| model.id.as_str())
                .collect::<Vec<_>>(),
            ["test:base-model", "other:variant:custom"]
        );
        let opencode = discover(CatalogHarness::OpenCode, &bin, &project, &env, None)
            .await
            .unwrap();
        assert_eq!(
            opencode
                .models
                .iter()
                .map(|model| model.id.as_str())
                .collect::<Vec<_>>(),
            ["openrouter/vendor/base-model", "test/variant:custom"]
        );
        assert!(pi
            .models
            .iter()
            .chain(&opencode.models)
            .all(|model| model.thought_levels.is_empty()));
        assert!(parse_pi_models("No models available. Sign in first.")
            .unwrap()
            .is_empty());
        assert!(parse_pi_models("model configuration failed").is_none());
        assert!(parse_opencode_models("configuration failed").is_none());
        assert!(parse_opencode_models("\n").unwrap().is_empty());
    }

    #[test]
    fn config_paths_follow_harness_directory_overrides_and_git_roots() {
        let fixture = Fixture::new();
        let root = &fixture.0;
        let home = root.join("home");
        let repository = root.join("repository");
        let project = repository.join("child");
        fs::create_dir_all(&project).unwrap();
        fs::write(repository.join(".git"), "gitdir: example").unwrap();
        let env = HashMap::from([
            (
                "KIMI_CODE_HOME".to_owned(),
                root.join("kimi").to_string_lossy().into_owned(),
            ),
            (
                "PI_CODING_AGENT_DIR".to_owned(),
                root.join("pi").to_string_lossy().into_owned(),
            ),
            (
                "OPENCODE_CONFIG".to_owned(),
                root.join("custom.json").to_string_lossy().into_owned(),
            ),
            (
                "XDG_CONFIG_HOME".to_owned(),
                root.join("xdg-config").to_string_lossy().into_owned(),
            ),
        ]);
        let kimi = ConfigPaths::new(CatalogHarness::Kimi, &env, &home, &home);
        assert_eq!(
            kimi.kimi_config(CatalogHarness::Kimi),
            Some(root.join("kimi/config.toml").as_path())
        );
        assert!(kimi.project.is_empty());
        let pi = ConfigPaths::new(CatalogHarness::Pi, &env, &home, &project);
        assert!(pi.global.contains(&root.join("pi/models.json")));
        assert!(pi.project.contains(&project.join(".pi/settings.json")));
        let opencode = ConfigPaths::new(CatalogHarness::OpenCode, &env, &home, &project);
        assert!(opencode
            .global
            .contains(&root.join("xdg-config/opencode/opencode.jsonc")));
        assert!(opencode.global.contains(&root.join("custom.json")));
        assert!(opencode
            .project
            .contains(&project.join(".opencode/opencode.json")));
        assert!(opencode
            .project
            .contains(&repository.join("opencode.jsonc")));
        assert!(opencode
            .project
            .iter()
            .all(|path| path.starts_with(&repository)));
    }

    #[tokio::test]
    async fn native_watcher_reports_changes_to_the_affected_scope() {
        let fixture = Fixture::new();
        let root = &fixture.0;
        let project = root.join("project");
        let other = root.join("other");
        fs::create_dir(&project).unwrap();
        fs::create_dir(&other).unwrap();
        let config = project.join(".opencode/opencode.json");
        let global = root.join("opencode.json");
        let scope = CatalogChanged {
            harness: "opencode",
            cwd: Some(project.to_string_lossy().into_owned()),
        };
        let (send, mut receive) = tokio::sync::mpsc::unbounded_channel();
        let watcher = start_watcher(move |event| {
            let _ = send.send(event);
        })
        .unwrap();
        {
            let mut watcher = watcher.lock().unwrap();
            watcher.track(scope.clone(), std::slice::from_ref(&config));
            watcher.track(
                CatalogChanged {
                    harness: "opencode",
                    cwd: Some(other.to_string_lossy().into_owned()),
                },
                &[other.join("opencode.json")],
            );
            watcher.track(
                CatalogChanged {
                    harness: "opencode",
                    cwd: None,
                },
                std::slice::from_ref(&global),
            );
            watcher.refresh_directories();
        }

        fs::write(other.join("unrelated.txt"), "ignored").unwrap();
        assert!(tokio::time::timeout(DEBOUNCE * 3, receive.recv())
            .await
            .is_err());

        fs::create_dir(config.parent().unwrap()).unwrap();
        fs::write(&config, "{}").unwrap();
        let timeout = Duration::from_secs(5);
        let event = tokio::time::timeout(timeout, receive.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(event == scope);
        let replacement = config.with_extension("tmp");
        fs::write(&replacement, "{}").unwrap();
        fs::rename(replacement, &config).unwrap();
        let event = tokio::time::timeout(timeout, receive.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(event == scope);
        fs::remove_file(&config).unwrap();
        let event = tokio::time::timeout(timeout, receive.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(event == scope);
        fs::write(global, "{}").unwrap();
        let event = tokio::time::timeout(timeout, receive.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(event.harness, "opencode");
        assert!(event.cwd.is_none());
    }
}
