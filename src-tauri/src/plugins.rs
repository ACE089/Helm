//! App-local registry for independently installed ACP harness adapters.

use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::hash::{Hash, Hasher};
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use semver::Version;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::State;
use tokio::process::Command;

use crate::atomic_file::write_file_atomic;
use crate::commands::AppState;
use crate::harness::{self, AcpLaunch};

pub(crate) const API_VERSION: Version = Version::new(1, 7, 0);
const MAX_DOCUMENT_BYTES: u64 = 128 * 1024;
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(60);
static CHANGE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static HEALTH: OnceLock<Mutex<HashMap<PathBuf, Health>>> = OnceLock::new();
static SEQUENCE: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Status {
    Ready,
    Disabled,
    Reapprove,
    Incompatible,
    Missing,
    Error,
}

#[derive(Debug)]
struct Problem {
    status: Status,
    message: String,
}

impl Problem {
    fn new(status: Status, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
        }
    }

    fn error(message: impl Into<String>) -> Self {
        Self::new(Status::Error, message)
    }

    fn io(action: &str, error: io::Error) -> Self {
        let status = if error.kind() == io::ErrorKind::NotFound {
            Status::Missing
        } else {
            Status::Error
        };
        Self::new(status, format!("{action}：{error}"))
    }
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum RuntimeType {
    Acp,
    Adapter,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
pub(crate) struct Runtime {
    #[serde(rename = "type")]
    kind: RuntimeType,
    command: String,
    #[serde(default)]
    args: Vec<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum SettingType {
    String,
    Boolean,
    Select,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
struct Setting {
    key: String,
    label: String,
    #[serde(rename = "type")]
    kind: SettingType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    default: Option<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    options: Vec<String>,
}

impl Setting {
    fn accepts(&self, value: &Value) -> bool {
        match self.kind {
            SettingType::String => value.as_str().is_some_and(|text| text.len() <= 8192),
            SettingType::Boolean => value.is_boolean(),
            SettingType::Select => value
                .as_str()
                .is_some_and(|text| self.options.iter().any(|option| option == text)),
        }
    }

    fn default_value(&self) -> Value {
        self.default.clone().unwrap_or_else(|| match self.kind {
            SettingType::String => Value::String(String::new()),
            SettingType::Boolean => Value::Bool(false),
            SettingType::Select => Value::String(self.options[0].clone()),
        })
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    id: String,
    name: String,
    version: String,
    api_version: String,
    runtime: Runtime,
    #[serde(default)]
    capabilities: Vec<String>,
    #[serde(default)]
    settings: Vec<Setting>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    mascot: Option<String>,
}

impl Manifest {
    fn read(root: &Path) -> Result<(Self, u64), Problem> {
        let path = root.join("manifest.json");
        let bytes = read_document(&path)
            .map_err(|error| Problem::io("无法读取插件 manifest.json", error))?;
        // Inspect the API version before deserializing fields that a newer API may have changed.
        let raw: Value = serde_json::from_slice(&bytes)
            .map_err(|error| Problem::error(format!("插件 manifest.json 格式错误：{error}")))?;
        let api_version = raw
            .get("apiVersion")
            .and_then(Value::as_str)
            .ok_or_else(|| Problem::error("插件 manifest.json 缺少 apiVersion"))?;
        let api = Version::parse(api_version)
            .map_err(|_| Problem::error("插件 apiVersion 必须是语义化版本，例如 1.0.0"))?;
        if api.major != API_VERSION.major || api.minor > API_VERSION.minor || !api.pre.is_empty() {
            return Err(Problem::new(
                Status::Incompatible,
                format!("插件需要 Harness API {api}，当前支持 {API_VERSION}，请更新插件或 Helm"),
            ));
        }
        let manifest: Self = serde_json::from_value(raw)
            .map_err(|error| Problem::error(format!("插件 manifest.json 字段无效：{error}")))?;
        manifest.validate()?;
        let mut hash = DefaultHasher::new();
        bytes.hash(&mut hash);
        Ok((manifest, hash.finish()))
    }

    fn validate(&self) -> Result<(), Problem> {
        if self.capabilities.iter().any(|cap| cap == "chat.questions")
            && Version::parse(&self.api_version).map_or(true, |version| version < Version::new(1, 4, 0)) {
            return Err(Problem::error("chat.questions 需要 Harness API 1.4.0"));
        }
        if self.capabilities.iter().any(|cap| cap == "updates")
            && Version::parse(&self.api_version).map_or(true, |version| version < Version::new(1, 6, 0)) {
            return Err(Problem::error("updates 需要 Harness API 1.6.0"));
        }
        if let Some(mascot) = &self.mascot {
            if Version::parse(&self.api_version).map_or(true, |version| version < Version::new(1, 7, 0)) {
                return Err(Problem::error("mascot 需要 Harness API 1.7.0"));
            }
            let relative = mascot
                .strip_prefix("./")
                .ok_or_else(|| Problem::error("mascot 必须是以 ./ 开头的插件内路径"))?;
            validate_relative_path(relative)?;
        }
        if !is_plugin(&self.id) {
            return Err(Problem::error(
                "插件 ID 必须使用 plugin. 前缀及小写字母、数字、短横线或下划线",
            ));
        }
        if self.name.trim().is_empty() || self.name.len() > 256 {
            return Err(Problem::error("插件名称不能为空或超过 256 字节"));
        }
        Version::parse(&self.version)
            .map_err(|_| Problem::error("插件 version 必须是语义化版本，例如 1.0.0"))?;
        if self.runtime.command.trim().is_empty()
            || self.runtime.command.contains('\0')
            || self.runtime.args.iter().any(|arg| arg.contains('\0'))
        {
            return Err(Problem::error("插件启动命令或参数无效"));
        }
        if let Some(relative) = self.runtime.command.strip_prefix("./") {
            validate_relative_path(relative)?;
        } else {
            let command = Path::new(&self.runtime.command);
            if !command.is_absolute() && command.components().count() != 1 {
                return Err(Problem::error(
                    "插件命令须为 PATH 中的文件名、绝对路径或以 ./ 开头的路径",
                ));
            }
        }
        for relative in self
            .runtime
            .args
            .iter()
            .filter_map(|arg| arg.strip_prefix("./"))
        {
            validate_relative_path(relative)?;
        }

        let mut keys = HashSet::new();
        for field in &self.settings {
            if !valid_key(&field.key) || !keys.insert(&field.key) || field.label.trim().is_empty() {
                return Err(Problem::error(format!(
                    "插件设置字段无效或重复：{}",
                    field.key
                )));
            }
            if matches!(field.kind, SettingType::Select)
                && (field.options.is_empty()
                    || field
                        .options
                        .iter()
                        .any(|option| option.is_empty() || option.len() > 8192))
            {
                return Err(Problem::error(format!("选择项缺少有效选项：{}", field.key)));
            }
            if field
                .default
                .as_ref()
                .is_some_and(|default| !field.accepts(default))
            {
                return Err(Problem::error(format!("设置默认值无效：{}", field.key)));
            }
        }
        Ok(())
    }

    fn values(&self, saved: &HashMap<String, Value>) -> HashMap<String, Value> {
        self.settings
            .iter()
            .map(|setting| {
                let value = saved
                    .get(&setting.key)
                    .filter(|value| setting.accepts(value))
                    .cloned()
                    .unwrap_or_else(|| setting.default_value());
                (setting.key.clone(), value)
            })
            .collect()
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    source: String,
    root: PathBuf,
    name: String,
    version: String,
    api_version: String,
    revision: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    git_commit: Option<String>,
    approved: Option<Runtime>,
    #[serde(default)]
    values: HashMap<String, Value>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginInfo {
    id: String,
    source: String,
    root: PathBuf,
    name: String,
    version: String,
    api_version: String,
    enabled: bool,
    status: Status,
    message: String,
    runtime: Option<Runtime>,
    capabilities: Vec<String>,
    settings: Vec<Setting>,
    values: HashMap<String, Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    mascot: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    mascot_error: Option<String>,
}

impl PluginInfo {
    fn unavailable(id: &str, record: Option<&Record>, problem: Problem) -> Self {
        Self {
            id: id.to_owned(),
            name: record
                .map(|record| record.name.clone())
                .unwrap_or_else(|| id.to_owned()),
            source: record
                .map(|record| record.source.clone())
                .unwrap_or_default(),
            root: record.map(|record| record.root.clone()).unwrap_or_default(),
            version: record
                .map(|record| record.version.clone())
                .unwrap_or_default(),
            api_version: record
                .map(|record| record.api_version.clone())
                .unwrap_or_default(),
            enabled: record.is_some_and(|record| record.approved.is_some()),
            status: problem.status,
            message: problem.message,
            runtime: record.and_then(|record| record.approved.clone()),
            capabilities: Vec::new(),
            settings: Vec::new(),
            values: HashMap::new(),
            mascot: None,
            mascot_error: None,
        }
    }
}

#[derive(PartialEq, Eq)]
struct Revision {
    record: String,
    manifest: u64,
}

struct Health {
    revision: Revision,
    status: Status,
    message: String,
    supported: Option<Value>,
}

struct Registry {
    dir: PathBuf,
}

impl Registry {
    fn new(state: &AppState) -> Self {
        Self {
            dir: state.claude_mode_path.with_file_name("harness-plugins"),
        }
    }

    fn path(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{id}.json"))
    }

    fn record(&self, id: &str) -> Result<Record, Problem> {
        if !is_plugin(id) {
            return Err(Problem::error("插件 ID 无效"));
        }
        let bytes = read_document(&self.path(id))
            .map_err(|error| Problem::io("无法读取插件注册信息", error))?;
        serde_json::from_slice(&bytes)
            .map_err(|error| Problem::error(format!("插件注册信息损坏：{error}")))
    }

    fn write(&self, id: &str, record: &mut Record) -> Result<(), String> {
        record.revision = nonce();
        let bytes = serde_json::to_vec_pretty(record).map_err(|error| error.to_string())?;
        if bytes.len() as u64 > MAX_DOCUMENT_BYTES {
            return Err("插件设置超过存储大小上限".into());
        }
        write_file_atomic(&self.path(id), &bytes, None)
            .map_err(|error| format!("无法保存插件注册信息：{error}"))?;
        forget_health(&self.path(id));
        Ok(())
    }

    fn manifest(&self, id: &str, record: &Record) -> Result<(Manifest, Revision), Problem> {
        let (manifest, hash) = Manifest::read(&record.root)?;
        if manifest.id != id {
            return Err(Problem::error(format!(
                "插件 ID 已从 {id} 改为 {}",
                manifest.id
            )));
        }
        let revision = Revision {
            record: record.revision.clone(),
            manifest: hash,
        };
        Ok((manifest, revision))
    }

    fn list(&self) -> Result<Vec<PluginInfo>, String> {
        let entries = match fs::read_dir(&self.dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(format!("无法读取插件列表：{error}")),
        };
        let mut plugins = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("json") {
                continue;
            }
            if let Some(id) = path
                .file_stem()
                .and_then(|id| id.to_str())
                .filter(|id| is_plugin(id))
            {
                plugins.push(self.info(id));
            }
        }
        plugins.sort_by(|left, right| {
            left.name
                .cmp(&right.name)
                .then_with(|| left.id.cmp(&right.id))
        });
        Ok(plugins)
    }

    fn info(&self, id: &str) -> PluginInfo {
        let record = match self.record(id) {
            Ok(record) => record,
            Err(problem) => return PluginInfo::unavailable(id, None, problem),
        };
        let (manifest, revision) = match self.manifest(id, &record) {
            Ok(manifest) => manifest,
            Err(problem) => return PluginInfo::unavailable(id, Some(&record), problem),
        };
        let (mut status, mut message) = match &record.approved {
            Some(runtime) if runtime == &manifest.runtime => (Status::Ready, String::new()),
            Some(_) => (
                Status::Reapprove,
                "启动命令已变更，请重新确认启用".to_owned(),
            ),
            None => (Status::Disabled, "确认信任插件后可启用".to_owned()),
        };
        let mut capabilities = manifest.capabilities.clone();
        if status == Status::Ready {
            if let Some(health) = health()
                .lock()
                .unwrap()
                .get(&self.path(id))
                .filter(|health| health.revision == revision)
            {
                status = health.status;
                message.clone_from(&health.message);
                if let Some(result) = &health.supported {
                    capabilities
                        .retain(|capability| supports(capability, result, &manifest.capabilities));
                }
            }
        }
        let values = manifest.values(&record.values);
        let enabled = record.approved.as_ref() == Some(&manifest.runtime);
        let (mascot, mascot_error) = match manifest.mascot.as_deref().filter(|_| enabled) {
            Some(path) => match read_mascot(&record.root, path) {
                Ok(pack) => (Some(pack), None),
                Err(error) => (None, Some(error)),
            },
            None => (None, None),
        };
        PluginInfo {
            id: manifest.id,
            source: record.source,
            root: record.root,
            name: manifest.name,
            version: manifest.version,
            api_version: manifest.api_version,
            enabled,
            status,
            message,
            runtime: Some(manifest.runtime),
            capabilities,
            settings: manifest.settings,
            values,
            mascot,
            mascot_error,
        }
    }

    fn prepare(
        &self,
        id: &str,
        mut env: HashMap<String, String>,
        allow_retry: bool,
    ) -> Result<(AcpLaunch, Revision), Problem> {
        let record = self.record(id)?;
        let (manifest, revision) = self.manifest(id, &record)?;
        if record.approved.as_ref() != Some(&manifest.runtime) {
            return Err(Problem::new(Status::Disabled, "请先在设置中确认并启用插件"));
        }
        let mut capabilities = manifest.capabilities.clone();
        if let Some(health) = health()
            .lock()
            .unwrap()
            .get(&self.path(id))
            .filter(|health| health.revision == revision)
        {
            if !allow_retry && health.status != Status::Ready {
                return Err(Problem::new(health.status, health.message.clone()));
            }
            if let Some(result) = &health.supported {
                capabilities.retain(|name| supports(name, result, &manifest.capabilities));
            }
        }

        let executable = &manifest.runtime.command;
        let bin = if let Some(relative) = executable.strip_prefix("./") {
            Some(resolve_relative(&record.root, relative)?)
        } else if Path::new(executable).is_absolute() {
            Some(PathBuf::from(executable))
        } else {
            harness::find_in_path(executable, env.get("PATH").map_or("", String::as_str))
        }
        .filter(|path| path.is_absolute() && is_executable(path))
        .ok_or_else(|| {
            Problem::new(
                Status::Missing,
                format!("找不到可执行的插件命令：{executable}"),
            )
        })?;

        let args = manifest
            .runtime
            .args
            .iter()
            .map(|arg| match arg.strip_prefix("./") {
                Some(relative) => resolve_relative(&record.root, relative)
                    .map(|path| path.to_string_lossy().into_owned()),
                None => Ok(arg.clone()),
            })
            .collect::<Result<Vec<_>, _>>()?;

        env.insert("HELM_HARNESS_PLUGIN_ID".into(), id.into());
        env.insert(
            "HELM_PLUGIN_ROOT".into(),
            record.root.to_string_lossy().into_owned(),
        );
        env.insert(
            "HELM_PLUGIN_SETTINGS".into(),
            serde_json::to_string(&manifest.values(&record.values))
                .map_err(|error| Problem::error(error.to_string()))?,
        );
        env.insert(
            "HELM_PLUGIN_CAPABILITIES".into(),
            serde_json::to_string(&capabilities)
                .map_err(|error| Problem::error(error.to_string()))?,
        );
        Ok((AcpLaunch { bin, args, env }, revision))
    }

    async fn probe(&self, id: &str, env: HashMap<String, String>) {
        let Ok(record) = self.record(id) else { return };
        let Ok((_, revision)) = self.manifest(id, &record) else {
            return;
        };
        let (status, message, supported) = match self.prepare(id, env, true) {
            Ok((launch, run_revision)) if run_revision == revision => {
                match crate::acp::probe(launch).await {
                    Ok(result) => (Status::Ready, String::new(), Some(result)),
                    Err(message) if message.starts_with("ACP 协议") => (
                        Status::Incompatible,
                        format!("{message}，请更新插件或它依赖的 CLI"),
                        None,
                    ),
                    Err(message) => (Status::Error, message, None),
                }
            }
            Err(problem) => (problem.status, problem.message, None),
            Ok(_) => return,
        };
        if self
            .record(id)
            .and_then(|record| self.manifest(id, &record))
            .is_ok_and(|(_, current)| current == revision)
        {
            health().lock().unwrap().insert(
                self.path(id),
                Health {
                    revision,
                    status,
                    message,
                    supported,
                },
            );
        }
    }

    async fn install(&self, source: &str, update: Option<(&str, Record)>) -> Result<(), String> {
        let git = source.starts_with("https://");
        let (root, source, staged) = if git {
            let source = git_url(source)?;
            let staged = download(&self.dir.join("checkouts"), &source).await?;
            (staged.path.clone(), source, Some(staged))
        } else {
            if update.is_some() {
                return Err("本地插件直接读取原目录，请修改后重新检查".into());
            }
            let path = Path::new(source);
            if !path.is_absolute() {
                return Err("请输入插件目录的绝对路径或 HTTPS Git 地址".into());
            }
            let root =
                fs::canonicalize(path).map_err(|error| format!("无法读取插件目录：{error}"))?;
            if !root.is_dir() {
                return Err("请选择含 manifest.json 的插件目录".into());
            }
            let source = root.to_string_lossy().into_owned();
            (root, source, None)
        };

        let commit = if staged.is_some() {
            Some(checked_out_commit(&root).await?)
        } else {
            None
        };
        let changed = self.register(source, root, commit, update)?;
        if let Some(staged) = staged.filter(|_| changed) {
            staged.keep();
        }
        Ok(())
    }

    fn register(
        &self,
        source: String,
        root: PathBuf,
        git_commit: Option<String>,
        update: Option<(&str, Record)>,
    ) -> Result<bool, String> {
        let (manifest, _) = Manifest::read(&root).map_err(|problem| problem.message)?;
        let values = if let Some((id, current)) = update {
            if manifest.id != id {
                return Err(format!("Git 更新中的插件 ID 必须为 {id}"));
            }
            if git_commit.is_some()
                && git_commit == current.git_commit
                && self.manifest(id, &current).is_ok()
            {
                return Ok(false);
            }
            current.values
        } else {
            if self.path(&manifest.id).exists() {
                return Err(format!("插件 {} 已导入", manifest.id));
            }
            HashMap::new()
        };
        let mut record = Record {
            source,
            root,
            name: manifest.name,
            version: manifest.version,
            api_version: manifest.api_version,
            approved: None,
            revision: String::new(),
            git_commit,
            values,
        };
        self.write(&manifest.id, &mut record)?;
        Ok(true)
    }
}

fn supports(capability: &str, initialize: &Value, declared: &[String]) -> bool {
    let caps = &initialize["agentCapabilities"];
    let sessions = &caps["sessionCapabilities"];
    let has = |value: &Value| value.is_object() || value.as_bool() == Some(true);
    let fork = has(&sessions["fork"]);
    match capability {
        "session.list" => has(&sessions["list"]),
        "session.resume" => has(&caps["loadSession"]) || has(&sessions["resume"]),
        "session.fork" | "session.forkAt" => fork,
        "chat.side" => fork && declared.iter().any(|cap| cap == "session.fork"),
        "chat.images" => caps["promptCapabilities"]["image"]
            .as_bool()
            .unwrap_or(false),
        "chat.plan" => caps["_meta"]["helm"]["plan"] == true,
        "chat.subagents" => has(&caps["_meta"]["helm"]["subagents"]),
        "chat.usage" => caps["_meta"]["helm"]["turnUsage"] == true,
        "usage.history" => caps["_meta"]["helm"]["usageHistory"] == true,
        "quota" => caps["_meta"]["helm"]["quota"] == true,
        "updates" => {
            let value = &caps["_meta"]["helm"]["updates"];
            value.as_bool() == Some(true)
                || (value.is_object() && value["check"].as_bool() != Some(false))
        }
        _ => true,
    }
}

fn nonce() -> String {
    let seq = SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    format!("{}-{now}-{seq}", std::process::id())
}

fn health() -> &'static Mutex<HashMap<PathBuf, Health>> {
    HEALTH.get_or_init(|| Mutex::new(HashMap::new()))
}

fn forget_health(path: &Path) {
    health().lock().unwrap().remove(path);
}

fn valid_key(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 96
        && value
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
}

pub fn is_plugin(id: &str) -> bool {
    id.strip_prefix("plugin.").is_some_and(|suffix| {
        suffix
            .bytes()
            .next()
            .is_some_and(|c| c.is_ascii_alphanumeric())
            && valid_key(suffix)
    })
}

fn validate_relative_path(relative: &str) -> Result<(), Problem> {
    let path = Path::new(relative);
    if relative.is_empty()
        || path
            .components()
            .any(|component| !matches!(component, Component::Normal(_)))
    {
        return Err(Problem::error(format!(
            "插件相对路径必须位于插件目录内：{relative}"
        )));
    }
    Ok(())
}

fn resolve_relative(root: &Path, relative: &str) -> Result<PathBuf, Problem> {
    validate_relative_path(relative)?;
    let path = root.join(relative);
    let resolved =
        fs::canonicalize(&path).map_err(|error| Problem::io("无法读取插件启动文件", error))?;
    if !resolved.starts_with(root) {
        return Err(Problem::error("插件的相对启动文件必须位于插件目录内"));
    }
    Ok(resolved)
}

fn read_mascot(root: &Path, path: &str) -> Result<Value, String> {
    let file = fs::canonicalize(root.join(path.trim_start_matches("./")))
        .map_err(|error| format!("无法读取桌宠文件：{error}"))?;
    if !file.starts_with(root) {
        return Err("桌宠文件必须位于插件目录内".into());
    }
    let bytes = read_document(&file).map_err(|error| format!("无法读取桌宠文件：{error}"))?;
    let pack: Value =
        serde_json::from_slice(&bytes).map_err(|error| format!("桌宠文件格式错误：{error}"))?;
    if !pack.is_object() {
        return Err("桌宠文件必须是 JSON 对象".into());
    }
    Ok(pack)
}

fn read_document(path: &Path) -> io::Result<Vec<u8>> {
    if !fs::symlink_metadata(path)?.is_file() {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "必须是普通文件"));
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
    }
    let file = options.open(path)?;
    let mut bytes = Vec::new();
    file.take(MAX_DOCUMENT_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_DOCUMENT_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "文件超过 128 KiB",
        ));
    }
    Ok(bytes)
}

fn is_executable(path: &Path) -> bool {
    fs::metadata(path).is_ok_and(|metadata| {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            metadata.is_file() && metadata.permissions().mode() & 0o111 != 0
        }
        #[cfg(not(unix))]
        metadata.is_file()
    })
}

fn git_url(source: &str) -> Result<String, String> {
    let url = reqwest::Url::parse(source).map_err(|_| "Git 地址无效".to_owned())?;
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("请使用不含登录凭据、查询参数或片段的 HTTPS Git 地址".into());
    }
    Ok(url.into())
}

// Failed checkouts are unregistered and cleaned up. A successful update leaves
// the previous checkout available to sessions that are already running.
struct Checkout {
    path: PathBuf,
    retained: bool,
}

impl Checkout {
    fn keep(mut self) {
        self.retained = true;
    }
}

impl Drop for Checkout {
    fn drop(&mut self) {
        if !self.retained {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

fn git_command(cwd: &Path) -> Command {
    let mut command = Command::new("git");
    command
        .current_dir(cwd)
        .env_clear()
        .envs(std::env::vars_os().filter(|(key, _)| {
            matches!(
                key.to_str(),
                Some(
                    "PATH"
                        | "https_proxy"
                        | "HTTPS_PROXY"
                        | "all_proxy"
                        | "ALL_PROXY"
                        | "no_proxy"
                        | "NO_PROXY"
                )
            )
        }))
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_TERMINAL_PROMPT", "0")
        .args([
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "protocol.allow=never",
            "-c",
            "protocol.https.allow=always",
            "-c",
            "http.followRedirects=false",
        ])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    command
}

async fn download(checkouts: &Path, source: &str) -> Result<Checkout, String> {
    fs::create_dir_all(checkouts).map_err(|error| format!("无法创建插件下载目录：{error}"))?;
    let checkouts = fs::canonicalize(checkouts).map_err(|error| error.to_string())?;
    let checkout = Checkout {
        path: checkouts.join(nonce()),
        retained: false,
    };
    let mut command = git_command(&checkouts);
    command
        .args([
            "clone",
            "--quiet",
            "--depth=1",
            "--no-tags",
            "--template=",
            "--",
            source,
        ])
        .arg(&checkout.path)
        .stdout(Stdio::null());
    let status = tokio::time::timeout(DOWNLOAD_TIMEOUT, command.status())
        .await
        .map_err(|_| "下载插件超时，请检查 Git 地址和网络后重试".to_owned())?
        .map_err(|error| format!("无法运行 Git：{error}"))?;
    if !status.success() {
        return Err(format!(
            "下载插件失败（{status}），请检查 Git 地址、访问权限和网络"
        ));
    }
    Ok(checkout)
}

async fn checked_out_commit(root: &Path) -> Result<String, String> {
    let mut command = git_command(root);
    command.args(["rev-parse", "--verify", "HEAD"]);
    let output = tokio::time::timeout(Duration::from_secs(3), command.output())
        .await
        .map_err(|_| "读取插件 Git 版本超时".to_owned())?
        .map_err(|error| format!("无法读取插件 Git 版本：{error}"))?;
    let hash = String::from_utf8_lossy(&output.stdout);
    let hash = hash.trim();
    if !output.status.success()
        || !matches!(hash.len(), 40 | 64)
        || !hash.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err("无法确认插件 Git 版本".to_owned());
    }
    Ok(hash.to_owned())
}

#[derive(Debug, Clone)]
pub struct UpdatePluginInfo {
    pub id: String,
    pub name: String,
    pub ready: bool,
    pub supports_updates: bool,
}

impl From<PluginInfo> for UpdatePluginInfo {
    fn from(info: PluginInfo) -> Self {
        let ready = info.enabled && info.status == Status::Ready;
        let supports_updates = info.capabilities.iter().any(|cap| cap == "updates");
        Self {
            id: info.id,
            name: info.name,
            ready,
            supports_updates,
        }
    }
}

pub fn update_plugins(state: &AppState) -> Vec<UpdatePluginInfo> {
    Registry::new(state)
        .list()
        .unwrap_or_default()
        .into_iter()
        .map(UpdatePluginInfo::from)
        .filter(|info| info.ready && info.supports_updates)
        .collect()
}

pub fn update_plugin(state: &AppState, id: &str) -> Option<UpdatePluginInfo> {
    if !is_plugin(id) {
        return None;
    }
    let registry = Registry::new(state);
    if !registry.path(id).exists() {
        return None;
    }
    Some(UpdatePluginInfo::from(registry.info(id)))
}

pub fn launch(
    state: &AppState,
    id: &str,
    env: HashMap<String, String>,
) -> Result<AcpLaunch, String> {
    Registry::new(state)
        .prepare(id, env, false)
        .map(|(launch, _)| launch)
        .map_err(|problem| problem.message)
}

#[tauri::command]
pub async fn plugin_manage(
    state: State<'_, AppState>,
    action: String,
    id: Option<String>,
    source: Option<String>,
    values: Option<HashMap<String, Value>>,
    runtime: Option<Runtime>,
) -> Result<Vec<PluginInfo>, String> {
    let registry = Registry::new(&state);
    if action == "list" {
        return registry.list();
    }
    if action == "probe" {
        let id = id
            .as_deref()
            .filter(|id| is_plugin(id))
            .ok_or("需要有效的插件 ID")?;
        let shell = state
            .base_env
            .get("SHELL")
            .map_or("/bin/zsh", String::as_str);
        let login = state
            .login_env
            .get_or_init(|| harness::read_login_env(shell))
            .await;
        registry
            .probe(id, harness::user_env(&state.base_env, login.as_ref()))
            .await;
        return registry.list();
    }

    let _guard = CHANGE.lock().await;
    if action == "import" {
        let source = source.as_deref().ok_or("需要插件目录或 HTTPS Git 地址")?;
        let source = if Path::new(source).is_absolute() {
            source
        } else {
            source.trim()
        };
        registry.install(source, None).await?;
        return registry.list();
    }

    let id = id
        .as_deref()
        .filter(|id| is_plugin(id))
        .ok_or("需要有效的插件 ID")?;
    if action == "remove" {
        fs::remove_file(registry.path(id))
            .map_err(|error| format!("无法移除插件注册信息：{error}"))?;
        forget_health(&registry.path(id));
        return registry.list();
    }

    let mut record = registry.record(id).map_err(|problem| problem.message)?;
    match action.as_str() {
        "update" => {
            let source = record.source.clone();
            registry.install(&source, Some((id, record))).await?;
            return registry.list();
        }
        "enable" => {
            let (manifest, _) = registry
                .manifest(id, &record)
                .map_err(|problem| problem.message)?;
            if runtime.as_ref() != Some(&manifest.runtime) {
                return Err("插件启动命令已变化，请重新检测并确认".into());
            }
            record.approved = Some(manifest.runtime);
        }
        "disable" => record.approved = None,
        "save" => {
            let (manifest, _) = registry
                .manifest(id, &record)
                .map_err(|problem| problem.message)?;
            for (key, value) in values.unwrap_or_default() {
                if !manifest
                    .settings
                    .iter()
                    .any(|field| field.key == key && field.accepts(&value))
                {
                    return Err(format!("插件设置值无效：{key}"));
                }
                record.values.insert(key, value);
            }
        }
        _ => return Err("未知插件操作".into()),
    }
    registry.write(id, &mut record)?;
    registry.list()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct Fixture {
        directory: PathBuf,
        registry: Registry,
    }

    impl Fixture {
        fn new() -> Self {
            let directory = std::env::temp_dir().join(format!("helm-plugin-test-{}", nonce()));
            fs::create_dir(&directory).unwrap();
            let directory = directory.canonicalize().unwrap();
            let registry = Registry {
                dir: directory.join("registry"),
            };
            Self {
                directory,
                registry,
            }
        }

        fn plugin_root(&self, folder: &str, id: &str) -> PathBuf {
            let root = self.directory.join(folder);
            fs::create_dir(&root).unwrap();
            fs::write(root.join("adapter"), "").unwrap();
            write_manifest(
                &root,
                &json!({
                    "id": id,
                    "name": id,
                    "version": "1.2.3",
                    "apiVersion": "1.0.0",
                    "runtime": { "type": "adapter", "command": "/bin/sh", "args": ["./adapter"] },
                    "capabilities": ["session.list", "session.resume", "chat.images", "chat.compact"],
                    "settings": [
                        { "key": "label", "label": "Label", "type": "string", "default": "default" },
                        { "key": "verbose", "label": "Verbose", "type": "boolean" },
                        { "key": "style", "label": "Style", "type": "select", "options": ["concise", "detailed"] }
                    ]
                }),
            );
            root
        }

        fn import(&self, root: &Path) {
            self.registry
                .register(
                    root.to_string_lossy().into_owned(),
                    root.to_owned(),
                    None,
                    None,
                )
                .unwrap();
        }

        fn enable(&self, id: &str) -> Record {
            let mut record = self.registry.record(id).unwrap();
            record.approved = Some(self.registry.manifest(id, &record).unwrap().0.runtime);
            self.registry.write(id, &mut record).unwrap();
            record
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.directory);
        }
    }

    fn write_manifest(root: &Path, json: &Value) {
        fs::write(
            root.join("manifest.json"),
            serde_json::to_vec(json).unwrap(),
        )
        .unwrap();
    }

    fn read_manifest_json(root: &Path) -> Value {
        serde_json::from_slice(&fs::read(root.join("manifest.json")).unwrap()).unwrap()
    }

    #[test]
    fn import_requires_trust_and_resolves_settings_and_paths() {
        let fixture = Fixture::new();
        let root = fixture.plugin_root("outside-repository", "plugin.example");
        fixture.import(&root);
        let registry = &fixture.registry;
        assert_eq!(registry.info("plugin.example").status, Status::Disabled);
        assert!(matches!(
            registry.prepare("plugin.example", HashMap::new(), false),
            Err(Problem {
                status: Status::Disabled,
                ..
            }),
        ));

        let mut record = fixture.enable("plugin.example");
        record.values.insert("label".into(), json!("custom"));
        registry.write("plugin.example", &mut record).unwrap();
        let (launch, _) = registry
            .prepare("plugin.example", HashMap::new(), false)
            .unwrap();
        assert_eq!(launch.bin, Path::new("/bin/sh"));
        assert_eq!(Path::new(&launch.args[0]), root.join("adapter"));
        assert_eq!(launch.env["HELM_HARNESS_PLUGIN_ID"], "plugin.example");
        assert_eq!(Path::new(&launch.env["HELM_PLUGIN_ROOT"]), root);
        assert_eq!(
            serde_json::from_str::<Value>(&launch.env["HELM_PLUGIN_SETTINGS"]).unwrap(),
            json!({ "label": "custom", "verbose": false, "style": "concise" })
        );

        let mut manifest = read_manifest_json(&root);
        manifest["version"] = json!("1.2.4");
        write_manifest(&root, &manifest);
        assert_eq!(registry.info("plugin.example").status, Status::Ready);
        manifest["runtime"]["args"] = json!(["-c", "true"]);
        write_manifest(&root, &manifest);
        assert_eq!(registry.info("plugin.example").status, Status::Reapprove);
    }

    #[test]
    fn broken_manifest_does_not_hide_another_plugin_and_same_api_recovers() {
        let fixture = Fixture::new();
        let old = fixture.plugin_root("first", "plugin.first");
        let next = fixture.plugin_root("second", "plugin.second");
        fixture.import(&old);
        fixture.import(&next);
        fixture.enable("plugin.first");
        fixture.enable("plugin.second");

        let manifest = read_manifest_json(&old);
        let mut new_format = manifest.clone();
        new_format["apiVersion"] = json!("2.0.0");
        new_format["runtime"] = json!("different API");
        write_manifest(&old, &new_format);
        let listed = fixture.registry.list().unwrap();
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].status, Status::Incompatible);
        assert_eq!(listed[1].status, Status::Ready);

        write_manifest(&old, &manifest);
        assert_eq!(fixture.registry.info("plugin.first").status, Status::Ready);
        fs::write(fixture.registry.path("plugin.second"), b"broken record").unwrap();
        assert_eq!(fixture.registry.list().unwrap().len(), 2);
        assert_eq!(fixture.registry.info("plugin.second").status, Status::Error);
    }

    #[test]
    fn update_validates_identity_and_preserves_settings() {
        let fixture = Fixture::new();
        let root = fixture.plugin_root("original", "plugin.example");
        let git = "https://example.invalid/plugin.git";
        fixture
            .registry
            .register(git.into(), root.clone(), Some("commit-a".into()), None)
            .unwrap();
        let mut record = fixture.enable("plugin.example");
        record.values.insert("verbose".into(), json!(true));
        fixture
            .registry
            .write("plugin.example", &mut record)
            .unwrap();
        let wrong = fixture.plugin_root("wrong", "plugin.other");
        assert!(fixture
            .registry
            .register(
                git.into(),
                wrong,
                Some("commit-b".into()),
                Some(("plugin.example", record))
            )
            .is_err());
        let info = fixture.registry.info("plugin.example");
        assert_eq!(info.root, root);
        assert_eq!(info.status, Status::Ready);

        let record = fixture.registry.record("plugin.example").unwrap();
        let same = fixture.plugin_root("same", "plugin.example");
        assert!(!fixture
            .registry
            .register(
                git.into(),
                same,
                Some("commit-a".into()),
                Some(("plugin.example", record))
            )
            .unwrap());
        assert_eq!(
            fixture.registry.info("plugin.example").status,
            Status::Ready
        );
        let record = fixture.registry.record("plugin.example").unwrap();
        let correct = fixture.plugin_root("correct", "plugin.example");
        fixture
            .registry
            .register(
                git.into(),
                correct.clone(),
                Some("commit-b".into()),
                Some(("plugin.example", record)),
            )
            .unwrap();
        let info = fixture.registry.info("plugin.example");
        assert_eq!(info.root, correct);
        assert_eq!(info.status, Status::Disabled);
        assert_eq!(info.values["verbose"], json!(true));
    }

    #[test]
    fn rejects_unsafe_sources_and_relative_launch_files() {
        for url in [
            "file:///tmp/plugin.git",
            "ssh://example.invalid/plugin.git",
            "https://name:secret@example.invalid/plugin.git",
            "https://example.invalid/plugin.git?token=secret",
            "https://example.invalid/plugin.git#branch",
        ] {
            assert!(git_url(url).is_err());
        }
        assert!(git_url("https://example.invalid/plugin.git").is_ok());
        for id in [
            "../plugin.demo",
            "plugin.",
            "plugin../demo",
            "plugin.UPPERCASE",
            "codex",
        ] {
            assert!(!is_plugin(id));
        }
        assert!(validate_relative_path("../../adapter").is_err());

        #[cfg(unix)]
        {
            let fixture = Fixture::new();
            let project = fixture.plugin_root("project", "plugin.example");
            let other = fixture.plugin_root("other", "plugin.other");
            fs::remove_file(project.join("adapter")).unwrap();
            std::os::unix::fs::symlink(other.join("adapter"), project.join("adapter")).unwrap();
            assert!(resolve_relative(&project, "adapter").is_err());
        }
    }

    #[tokio::test]
    async fn probe_limits_capabilities_and_recovers_after_protocol_fix() {
        let fixture = Fixture::new();
        let root = fixture.plugin_root("probe", "plugin.example");
        fixture.import(&root);
        let registry = &fixture.registry;
        registry.probe("plugin.example", HashMap::new()).await;
        assert_eq!(registry.info("plugin.example").status, Status::Disabled);
        fixture.enable("plugin.example");

        let adapter = root.join("adapter");
        fs::write(
            &adapter,
            "IFS= read -r request\nprintf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":999}}'\n",
        ).unwrap();
        registry.probe("plugin.example", HashMap::new()).await;
        assert_eq!(registry.info("plugin.example").status, Status::Incompatible);
        assert!(matches!(
            registry.prepare("plugin.example", HashMap::new(), false),
            Err(Problem {
                status: Status::Incompatible,
                ..
            }),
        ));

        fs::write(
            adapter,
            "IFS= read -r request\nprintf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1,\"agentCapabilities\":{\"sessionCapabilities\":{\"list\":{}}}}}'\n",
        ).unwrap();
        registry.probe("plugin.example", HashMap::new()).await;
        let info = registry.info("plugin.example");
        assert_eq!(info.status, Status::Ready, "{}", info.message);
        assert_eq!(info.capabilities, ["session.list", "chat.compact"]);
    }

    #[tokio::test]
    async fn supports_subagents_capability_and_backward_compatible_api_1_0() {
        let fixture = Fixture::new();
        let root = fixture.plugin_root("subagents", "plugin.subagents");
        let mut manifest = read_manifest_json(&root);
        manifest["apiVersion"] = json!("1.0.0");
        manifest["capabilities"] = json!(["chat.subagents", "chat.compact"]);
        write_manifest(&root, &manifest);
        fixture.import(&root);
        fixture.enable("plugin.subagents");

        let adapter = root.join("adapter");
        fs::write(
            &adapter,
            "IFS= read -r request\nprintf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1,\"agentCapabilities\":{\"_meta\":{\"helm\":{\"subagents\":true}}}}}'\n",
        ).unwrap();
        fixture.registry.probe("plugin.subagents", HashMap::new()).await;
        let info = fixture.registry.info("plugin.subagents");
        assert_eq!(info.status, Status::Ready, "{}", info.message);
        assert_eq!(info.capabilities, ["chat.subagents", "chat.compact"]);

        fs::write(
            &adapter,
            "IFS= read -r request\nprintf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1,\"agentCapabilities\":{}}}'\n",
        ).unwrap();
        fixture.registry.probe("plugin.subagents", HashMap::new()).await;
        assert_eq!(fixture.registry.info("plugin.subagents").capabilities, ["chat.compact"]);

        manifest["apiVersion"] = json!("1.8.0");
        write_manifest(&root, &manifest);
        assert_eq!(fixture.registry.info("plugin.subagents").status, Status::Incompatible);
    }

    #[test]
    fn updates_capability_requires_api_1_6_and_accepts_bool_or_object_handshake() {
        let fixture = Fixture::new();
        let root = fixture.plugin_root("updates", "plugin.updates");
        let mut manifest = read_manifest_json(&root);
        manifest["capabilities"] = json!(["updates"]);
        manifest["apiVersion"] = json!("1.5.0");
        write_manifest(&root, &manifest);
        assert!(Manifest::read(&root).is_err());

        manifest["apiVersion"] = json!("1.6.0");
        write_manifest(&root, &manifest);
        assert!(Manifest::read(&root).is_ok());

        let declared = vec!["updates".to_string()];
        assert!(supports(
            "updates",
            &json!({"agentCapabilities":{"_meta":{"helm":{"updates":true}}}}),
            &declared,
        ));
        assert!(supports(
            "updates",
            &json!({"agentCapabilities":{"_meta":{"helm":{"updates":{"check":true,"run":true}}}}}),
            &declared,
        ));
        assert!(!supports(
            "updates",
            &json!({"agentCapabilities":{"_meta":{"helm":{"updates":{"check":false}}}}}),
            &declared,
        ));
        assert!(!supports(
            "updates",
            &json!({"agentCapabilities":{}}),
            &declared,
        ));
    }

    #[test]
    fn mascot_requires_api_1_7_and_is_read_from_the_enabled_plugin_directory() {
        let fixture = Fixture::new();
        let root = fixture.plugin_root("mascot", "plugin.mascot");
        let mut manifest = read_manifest_json(&root);
        manifest["mascot"] = json!("./mascot.json");
        manifest["apiVersion"] = json!("1.6.0");
        write_manifest(&root, &manifest);
        assert!(Manifest::read(&root).is_err());

        manifest["apiVersion"] = json!("1.7.0");
        for outside in ["mascot.json", "../mascot.json", "./../mascot.json", "/tmp/mascot.json"] {
            manifest["mascot"] = json!(outside);
            write_manifest(&root, &manifest);
            assert!(Manifest::read(&root).is_err(), "{outside}");
        }
        manifest["mascot"] = json!("./mascot.json");
        write_manifest(&root, &manifest);
        fs::write(root.join("mascot.json"), r#"{"format":1}"#).unwrap();
        fixture.import(&root);

        let info = fixture.registry.info("plugin.mascot");
        assert!(info.mascot.is_none() && info.mascot_error.is_none());

        fixture.enable("plugin.mascot");
        let info = fixture.registry.info("plugin.mascot");
        assert_eq!(info.mascot, Some(json!({ "format": 1 })));
        assert_eq!(info.mascot_error, None);

        for (content, expected) in [("[1]", "JSON 对象"), ("{", "格式错误")] {
            fs::write(root.join("mascot.json"), content).unwrap();
            let info = fixture.registry.info("plugin.mascot");
            assert_eq!(info.status, Status::Ready, "{}", info.message);
            assert!(info.mascot.is_none());
            assert!(info.mascot_error.unwrap().contains(expected));
        }

        fs::write(root.join("mascot.json"), vec![b' '; MAX_DOCUMENT_BYTES as usize + 1]).unwrap();
        assert!(fixture.registry.info("plugin.mascot").mascot_error.unwrap().contains("128 KiB"));

        fs::remove_file(root.join("mascot.json")).unwrap();
        #[cfg(unix)]
        {
            let secret = fixture.directory.join("secret.json");
            fs::write(&secret, r#"{"format":1}"#).unwrap();
            std::os::unix::fs::symlink(&secret, root.join("mascot.json")).unwrap();
            let info = fixture.registry.info("plugin.mascot");
            assert!(info.mascot.is_none());
            assert!(info.mascot_error.unwrap().contains("插件目录内"));
        }
    }

    #[test]
    fn questions_require_api_1_4() {
        let fixture = Fixture::new();
        let root = fixture.plugin_root("questions", "plugin.questions");
        let mut manifest = read_manifest_json(&root);
        manifest["capabilities"] = json!(["chat.questions"]);
        manifest["apiVersion"] = json!("1.3.0");
        write_manifest(&root, &manifest);
        assert!(Manifest::read(&root).is_err());
        manifest["apiVersion"] = json!("1.4.0");
        write_manifest(&root, &manifest);
        assert!(Manifest::read(&root).is_ok());
        assert!(supports("chat.questions", &json!({"agentCapabilities":{}}), &["chat.questions".into()]));
    }
}
