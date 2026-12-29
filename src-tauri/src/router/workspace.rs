use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::atomic_file::write_file_atomic;

use super::INSTRUCTIONS;

const MARKER: &str = ".helm-router.json";
const MARKER_BYTES: &[u8] = b"{\"owner\":\"Helm\",\"version\":1}\n";
const LEGACY_AGY_MCP: &str = ".agents/mcp_config.json";
const MCP: &str = ".mcp.json";
const HOOKS: &str = ".agents/hooks.json";
const AGENT_FILE: &str = ".agents/agents/helm-router.md";
pub(super) const SKILL: &str = ".agents/skills/helm-router/SKILL.md";

pub(crate) const AGENT: &str = "helm-router";

#[derive(Debug, Default, Deserialize, Serialize)]
struct Registry {
    selected: Option<PathBuf>,
    roots: Vec<PathBuf>,
    sessions: HashMap<String, PathBuf>,
}

#[derive(Serialize)]
pub(crate) struct WorkspaceCheck {
    pub path: PathBuf,
    pub updates: Vec<&'static str>,
}

pub(crate) struct Workspaces {
    registry: PathBuf,
    lock: Mutex<()>,
}

impl Workspaces {
    pub fn new(registry: PathBuf) -> Self {
        Self {
            registry,
            lock: Mutex::new(()),
        }
    }

    fn read(&self) -> Result<Registry, String> {
        match fs::read(&self.registry) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| e.to_string()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Registry::default()),
            Err(error) => Err(error.to_string()),
        }
    }

    fn write(&self, registry: &Registry) -> Result<(), String> {
        let bytes = serde_json::to_vec(registry).map_err(|e| e.to_string())?;
        write_file_atomic(&self.registry, &bytes, None).map_err(|e| e.to_string())
    }

    pub fn setup(
        &self,
        parent: &Path,
        name: Option<&str>,
        existing: bool,
        protected: Vec<PathBuf>,
    ) -> Result<PathBuf, String> {
        let _lock = self.lock.lock().unwrap();
        let parent = canonical_dir(parent)?;
        let folder = if existing {
            if name.is_some() {
                return Err("关联已有文件夹时无需输入名称".into());
            }
            parent
        } else {
            let name = name.ok_or("请输入 Router 文件夹名称")?;
            if name.is_empty()
                || name.trim() != name
                || name.contains(['/', '\\', '\0'])
                || !matches!(
                    Path::new(name).components().next(),
                    Some(Component::Normal(_))
                )
            {
                return Err("Router 名称只能是单个文件夹名称".into());
            }
            parent.join(name)
        };
        check_location(&folder, &protected)?;
        let mut registry = self.read()?;
        let config = config_files()?;
        if !existing {
            fs::create_dir(&folder).map_err(|e| format!("无法创建 Router 目录：{e}"))?;
        }
        let empty = fs::read_dir(&folder).map_err(err)?.all(|entry| {
            entry.is_ok_and(|entry| {
                entry.file_name() == ".DS_Store"
                    && entry.file_type().is_ok_and(|kind| kind.is_file())
            })
        });
        let mut created = Vec::new();
        let result = (|| {
            if empty {
                initialize(&folder, &config, &mut created)?;
            }
            validate_contents(&folder, &config, true)?;
            if !registry.roots.contains(&folder) {
                registry.roots.push(folder.clone());
            }
            registry.selected = Some(folder.clone());
            self.write(&registry)?;
            Ok(folder.clone())
        })();
        if result.is_err() {
            for (path, directory) in created.into_iter().rev() {
                if directory {
                    let _ = fs::remove_dir(path);
                } else {
                    let _ = fs::remove_file(path);
                }
            }
            if !existing {
                let _ = fs::remove_dir(&folder);
            }
        }
        result
    }

    pub fn validate(&self, directory: &Path, protected: &[PathBuf]) -> Result<PathBuf, String> {
        self.check_config(directory, protected, true)
            .map(|check| check.path)
    }

    pub fn check_config(
        &self,
        directory: &Path,
        protected: &[PathBuf],
        apply: bool,
    ) -> Result<WorkspaceCheck, String> {
        self.validate_selected(directory, protected, None, apply)
    }

    fn validate_selected(
        &self,
        directory: &Path,
        protected: &[PathBuf],
        resume: Option<(&str, &str)>,
        apply: bool,
    ) -> Result<WorkspaceCheck, String> {
        let _lock = self.lock.lock().unwrap();
        let directory = canonical_dir(directory)?;
        check_location(&directory, protected)?;
        let current = self.read()?;
        if current.selected.as_ref() != Some(&directory) {
            return Err("请先在 Helm 确认关联此 Router 工作区".into());
        }
        if let Some((harness, id)) = resume {
            let key = format!("{harness}:{id}");
            if current.sessions.get(&key) != Some(&directory) {
                return Err("该原生会话未绑定到当前 Router 工作区".into());
            }
        }
        let updates = validate_contents(&directory, &config_files()?, apply)?;
        Ok(WorkspaceCheck {
            path: directory,
            updates,
        })
    }

    pub fn check_router(
        &self,
        cwd: &Path,
        harness: &str,
        resume: Option<&str>,
    ) -> Result<(), String> {
        self.validate_selected(cwd, &[], resume.map(|id| (harness, id)), true)
            .map(|_| ())
    }

    pub fn check_worker(
        &self,
        cwd: &Path,
        harness: &str,
        resume: Option<&str>,
    ) -> Result<(), String> {
        if self.is_router(cwd, harness, resume) {
            return Err("Router 工作区和会话只能通过 Router 打开".into());
        }
        Ok(())
    }

    pub fn is_router(&self, cwd: &Path, harness: &str, id: Option<&str>) -> bool {
        let Ok(registry) = self.read() else {
            return false;
        };
        if id.is_some_and(|id| registry.sessions.contains_key(&format!("{harness}:{id}"))) {
            return true;
        }
        let cwd = fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_owned());
        registry.roots.iter().any(|root| cwd.starts_with(root))
    }

    pub fn record_session(&self, harness: &str, id: &str, cwd: &Path) -> Result<(), String> {
        if id.is_empty()
            || id.len() > 128
            || !id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b':'))
        {
            return Err("无效的 Router 原生会话 ID".into());
        }
        let _lock = self.lock.lock().unwrap();
        let mut registry = self.read()?;
        let key = format!("{harness}:{id}");
        let cwd = canonical_dir(cwd)?;
        if registry.sessions.get(&key) == Some(&cwd) {
            return Ok(());
        }
        if registry.sessions.contains_key(&key) || !registry.roots.contains(&cwd) {
            return Err("Router 会话与工作区不匹配".into());
        }
        registry.sessions.insert(key, cwd);
        self.write(&registry)
    }
}

fn err(error: std::io::Error) -> String {
    error.to_string()
}

fn canonical_dir(path: &Path) -> Result<PathBuf, String> {
    if !path.is_absolute() {
        return Err("请选择绝对目录".into());
    }
    let canonical = fs::canonicalize(path).map_err(|e| format!("Router 目录无法访问：{e}"))?;
    if !canonical.is_dir() {
        return Err("请选择文件夹".into());
    }
    Ok(canonical)
}

fn overlaps(a: &Path, b: &Path) -> bool {
    a.starts_with(b) || b.starts_with(a)
}

fn check_location(directory: &Path, protected: &[PathBuf]) -> Result<(), String> {
    let home = dirs::home_dir().and_then(|home| fs::canonicalize(home).ok());
    if home
        .as_deref()
        .is_some_and(|home| home.starts_with(directory))
        || directory.parent().is_none()
    {
        return Err("请选择一个独立的 Router 文件夹".into());
    }
    let global_names = [
        ".claude",
        ".codex",
        ".gemini",
        ".agents",
        ".config/antigravity",
        ".config/claude",
        ".config/codex",
        ".antigravity",
        "Library/Application Support/Claude",
        "Library/Application Support/Antigravity",
        "Library/Application Support/OpenAI",
    ];
    let globals = home
        .iter()
        .flat_map(|home| global_names.iter().map(move |name| home.join(name)));
    let env_paths = ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "GEMINI_CLI_HOME"]
        .into_iter()
        .filter_map(std::env::var_os)
        .map(PathBuf::from)
        .filter(|path| path.is_absolute());
    let shared_temp = fs::canonicalize("/tmp").unwrap_or_else(|_| PathBuf::from("/tmp"));
    let user_temp = fs::canonicalize(std::env::temp_dir()).ok();
    for path in protected {
        if !path.is_absolute() {
            continue;
        }
        let canonical = fs::canonicalize(path).unwrap_or_else(|_| path.clone());
        // Session directories sometimes only describe the agent's starting point
        // in a shared parent. An actual repository under it is checked below.
        let shared_parent = canonical.parent().is_none()
            || canonical == shared_temp
            || user_temp.as_ref() == Some(&canonical)
            || home.as_ref() == Some(&canonical);
        if (canonical == directory || !shared_parent)
            && (overlaps(directory, path) || overlaps(directory, &canonical))
        {
            return Err(format!("Router 目录与业务工作区重叠：{}", path.display()));
        }
    }
    for path in globals.chain(env_paths) {
        if path.is_absolute()
            && (overlaps(directory, &path)
                || fs::canonicalize(&path).is_ok_and(|canonical| overlaps(directory, &canonical)))
        {
            return Err(format!(
                "Router 目录与业务工作区或 Agent 配置目录重叠：{}",
                path.display()
            ));
        }
    }
    for ancestor in directory.ancestors() {
        if ancestor.join(".git").symlink_metadata().is_ok()
            || (ancestor.join("HEAD").is_file()
                && ancestor.join("objects").is_dir()
                && ancestor.join("refs").is_dir())
        {
            return Err("Router 目录必须位于 Git 仓库和 Worktree 之外".into());
        }
    }
    Ok(())
}

pub(crate) fn helper_exe() -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(err)?;
    // A real ACP client needs the app's stdio entry point, not libtest's main.
    #[cfg(test)]
    let exe = std::env::var_os("HELM_ROUTER_TEST_EXE")
        .map(PathBuf::from)
        .unwrap_or(exe);
    Ok(exe)
}

// Old workspaces are allowed to retain only the exact file generated by Helm.
// New ones receive the server through ACP and need no agy MCP file.
pub(super) fn legacy_agy_mcp() -> Result<Vec<u8>, String> {
    let exe = helper_exe()?;
    let names = [
        "list_workspaces",
        "search_sessions",
        "get_task",
        "create_worker",
        "send_message",
        "open_session",
    ];
    let tool_options: serde_json::Map<String, serde_json::Value> = names
        .iter()
        .map(|&name| (name.to_string(), json!({"eager":true,"background":"off"})))
        .collect();
    serde_json::to_vec_pretty(&json!({"mcpServers":{AGENT:{
        "command":exe,"args":["--helm-router-mcp"],"enabledTools":names,"tools":tool_options
    }}}))
    .map_err(|e| e.to_string())
}

#[cfg(test)]
pub(super) fn legacy_skill() -> String {
    format!("---\nname: helm-router\ndescription: Search Helm sessions and dispatch authorized work.\n---\n\n{INSTRUCTIONS}\n")
}

// Keep previous runtime templates bound to the running executable. Never
// extract a command from an untrusted workspace to recognize an old version.
fn runtime_files_v1(exe: &Path) -> Result<[(&'static str, Vec<u8>); 2], String> {
    let mcp = serde_json::to_vec_pretty(&json!({"mcpServers":{AGENT:{
        "command":exe,"args":["--helm-router-mcp"],"alwaysLoad":true
    }}}))
    .map_err(|e| e.to_string())?;
    let policy = format!(
        "'{}' --helm-router-agy-policy",
        exe.to_string_lossy().replace('\'', "'\\''")
    );
    let hooks = serde_json::to_vec_pretty(&json!({"helm-router-policy":{"PreToolUse":[{
        "matcher":".*","hooks":[{"type":"command","command":policy,"timeout":3}]
    }]}}))
    .map_err(|e| e.to_string())?;
    Ok([(MCP, mcp), (HOOKS, hooks)])
}

fn config_files() -> Result<Vec<(&'static str, Vec<u8>)>, String> {
    let [mcp, hooks] = runtime_files_v1(&helper_exe()?)?;
    let description = serde_json::to_string(super::SKILL_DESCRIPTION).map_err(|e| e.to_string())?;
    let skill = format!(
        "---\nname: helm-router\ndescription: {description}\n---\n\n{}\n",
        super::system_instructions()
    );
    let agent = format!("---\nname: helm-router\ndescription: Helm task dispatch conversation\nmainAgent: true\nsubagent: false\nmodel: inherit\ntools: []\ninheritMcp: true\ninheritCustomizations: true\ncommandExecutionPolicy: off\n---\n\n{INSTRUCTIONS}\n");
    Ok(vec![
        mcp,
        hooks,
        (AGENT_FILE, agent.into_bytes()),
        (SKILL, skill.into_bytes()),
        (MARKER, MARKER_BYTES.to_vec()),
    ])
}

fn initialize(
    folder: &Path,
    files: &[(&str, Vec<u8>)],
    created: &mut Vec<(PathBuf, bool)>,
) -> Result<(), String> {
    for (file, content) in files {
        let path = folder.join(file);
        let mut ancestors: Vec<_> = path
            .ancestors()
            .skip(1)
            .take_while(|path| *path != folder)
            .collect();
        ancestors.reverse();
        for directory in ancestors {
            if !created.iter().any(|(created, _)| created == directory) {
                fs::create_dir(directory).map_err(err)?;
                created.push((directory.to_owned(), true));
            }
        }
        let mut output = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&path)
            .map_err(|e| format!("无法在 Router 目录写入 {file}：{e}"))?;
        created.push((path, false));
        output.write_all(content).map_err(err)?;
        output.sync_all().map_err(err)?;
    }
    Ok(())
}

// Append released templates, including the current version, so skipping
// releases is safe even if the shared instructions change again.
const DOCUMENTS: &[(&str, u64, &str)] = &[
    (SKILL, 1356, "jzHmlLhD85VznbSzOBd/c4NoILWLt1O60UH8PlAXiPU="),
    (SKILL, 4300, "Eo299C5kRDG/tW2Kik5yQFPUmvc5mPp6/8lE+Bu1YTA="),
    (SKILL, 4711, "+swGgjPPkd8+r0IfO192oBXVHxIIZb6kts51nZi41+g="),
    (
        AGENT_FILE,
        1467,
        "HR1fUq7i9HRMwI575EZwr/L1ivlJDxW2Iwi38YJWT1A=",
    ),
];

fn known_template(name: &str, bytes: &[u8]) -> Result<bool, String> {
    if matches!(name, MCP | HOOKS) {
        return Ok(runtime_files_v1(&helper_exe()?)?
            .iter()
            .any(|(file, template)| *file == name && template == bytes));
    }
    let digest = STANDARD.encode(Sha256::digest(bytes));
    Ok(DOCUMENTS.contains(&(name, bytes.len() as u64, &digest)))
}

fn read_config(path: &Path) -> Result<Vec<u8>, String> {
    let invalid = || format!("Router 配置缺失或已变更：{}", path.display());
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|_| invalid())?;
    let meta = file.metadata().map_err(err)?;
    if !meta.is_file() || meta.nlink() != 1 || meta.uid() != unsafe { libc::geteuid() } {
        return Err(invalid());
    }
    let mut bytes = Vec::new();
    file.take(64 * 1024 + 1)
        .read_to_end(&mut bytes)
        .map_err(err)?;
    if bytes.len() > 64 * 1024 {
        return Err(invalid());
    }
    Ok(bytes)
}

fn validate_contents(
    root: &Path,
    files: &[(&'static str, Vec<u8>)],
    apply: bool,
) -> Result<Vec<&'static str>, String> {
    fn walk(root: &Path, relative: &Path, files: &[(&str, Vec<u8>)]) -> Result<(), String> {
        for entry in fs::read_dir(root.join(relative)).map_err(err)? {
            let entry = entry.map_err(err)?;
            let path = relative.join(entry.file_name());
            let kind = entry.file_type().map_err(err)?;
            if kind.is_file() && path == Path::new(LEGACY_AGY_MCP) {
                let expected = legacy_agy_mcp()?;
                if read_config(&entry.path())? != expected {
                    return Err(format!("Router 配置已变更：{}", path.display()));
                }
                continue;
            }
            if kind.is_dir() && path == Path::new(super::memory::DIRECTORY) {
                super::memory::validate_tree(&entry.path())?;
                continue;
            }
            if kind.is_dir()
                && files
                    .iter()
                    .any(|(name, _)| Path::new(name).starts_with(&path))
            {
                walk(root, &path, files)?;
            } else if !(kind.is_file() && files.iter().any(|(name, _)| Path::new(name) == path)) {
                // Finder may create this metadata when the user chooses a folder.
                if !(kind.is_file() && path == Path::new(".DS_Store")) {
                    return Err(format!("目录含有非 Helm 管理的文件：{}", path.display()));
                }
            }
        }
        Ok(())
    }

    walk(root, Path::new(""), files)?;
    let mut upgrades = Vec::new();
    for (name, expected) in files {
        let path = root.join(name);
        let actual = read_config(&path)?;
        if actual != *expected {
            if !known_template(name, &actual)? {
                return Err(format!("Router 配置已变更：{}", path.display()));
            }
            upgrades.push((*name, actual, expected));
        }
    }
    #[cfg(unix)]
    if !std::os::unix::ffi::OsStrExt::as_bytes(root.as_os_str()).contains(&0) {
        let root = std::ffi::CString::new(std::os::unix::ffi::OsStrExt::as_bytes(root.as_os_str()))
            .map_err(|e| e.to_string())?;
        if unsafe { libc::access(root.as_ptr(), libc::W_OK | libc::X_OK) } != 0 {
            return Err("Router 工作区不可写".into());
        }
    }
    // Recheck the original bytes after validating the entire workspace. Each
    // replacement is atomic and a retry can finish a partially applied batch.
    if apply {
        for (name, original, expected) in &upgrades {
            let path = root.join(name);
            if read_config(&path)? != *original {
                return Err(format!("Router 配置缺失或已变更：{}", path.display()));
            }
            write_file_atomic(&path, expected, None).map_err(err)?;
        }
    }
    Ok(upgrades.into_iter().map(|(name, _, _)| name).collect())
}

#[test]
fn released_router_templates_are_pinned_for_the_next_upgrade() {
    for (name, bytes) in config_files().unwrap() {
        if name != MARKER {
            assert!(
                known_template(name, &bytes).unwrap(),
                "Register the new {name} template without removing previous versions"
            );
        }
    }
    let runtime = runtime_files_v1(Path::new("/path/to/Helm")).unwrap();
    assert_eq!(
        runtime.map(|(_, bytes)| STANDARD.encode(Sha256::digest(bytes))),
        [
            "url9IPMnefB1et5i48G1Qmd4UyVFaiMaAfE76xpKakU=",
            "bXfHnKfpzSizAfnocig2Hku7g2xSawfA7mNIscxemR8="
        ],
        "Keep the v1 MCP and hook templates intact when adding a new version"
    );
}

#[test]
fn validates_the_whole_batch_before_updating_runtime_files_and_documents() {
    let temp = crate::git_ops::tests::TempDir::new("router-upgrade");
    let root = &temp.path;
    let mut next = config_files().unwrap();
    initialize(root, &next, &mut Vec::new()).unwrap();
    // Simulate a later release changing all four templates together.
    for (name, bytes) in &mut next {
        if *name != MARKER {
            bytes.push(b'\n');
        }
    }
    let expected = [MCP, HOOKS, AGENT_FILE, SKILL];
    assert_eq!(validate_contents(root, &next, false).unwrap(), expected);
    let original = fs::read(root.join(MCP)).unwrap();
    fs::remove_file(root.join(MARKER)).unwrap();
    assert!(validate_contents(root, &next, true).is_err());
    assert_eq!(fs::read(root.join(MCP)).unwrap(), original);
    fs::write(root.join(MARKER), MARKER_BYTES).unwrap();
    assert_eq!(validate_contents(root, &next, true).unwrap(), expected);
    assert!(validate_contents(root, &next, false).unwrap().is_empty());
}
