mod search;

pub use search::{search_external_dependencies, ExternalDependencyEntry};
pub(crate) use search::matches_camel_case;

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::project_files::{
    self, canonicalize_cwd, infer_language, is_java_identifier, is_sensitive_external_path,
    read_external_dependency_file, to_posix_rel, unzip_entry, ProjectFileError,
    WorkspaceFileContent, MAX_TEXT_BYTES,
};

const MAX_ZIP_EOCD_TAIL: u64 = 65_557;
const MAX_ZIP_CD_BYTES: usize = 8 * 1024 * 1024;
const MAX_M2_SCAN_JARS: usize = 300;
const MAX_GRADLE_SCAN_JARS: usize = 200;
const MAX_WORKSPACE_JARS: usize = 100;
const MAX_INNER_CLASSES: usize = 64;
const MAX_CLASS_BYTES: usize = 2 * 1024 * 1024;
const MAX_PTH_FILES: usize = 64;
const MAX_PTH_BYTES: u64 = 64 * 1024;
const MAX_GO_PKG_FILES: usize = 64;

const MAX_RESOLVE_CACHE: usize = 64;
const MAX_WATCHED_FILES: usize = 256;
const RESOLVE_CACHE_TTL: Duration = Duration::from_secs(15);
const MAX_DECOMPILE_ENTRIES: usize = 16;
const MAX_DECOMPILE_BYTES: usize = 2 * 1024 * 1024;

const DECOMPILER_TIMEOUT: Duration = Duration::from_secs(8);
const JAVAP_TIMEOUT: Duration = Duration::from_secs(6);

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub enum ExternalDependencyEcosystem {
    Jvm,
    Rust,
    Python,
    Node,
    Go,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalDependencyQuery {
    pub ecosystem: ExternalDependencyEcosystem,
    pub specifier: String,
    #[serde(default)]
    pub symbol: Option<String>,
    #[serde(default)]
    pub extra_packages: Option<Vec<String>>,
    pub source_path: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedExternalDependency {
    pub path: String,
    pub content: WorkspaceFileContent,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<usize>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Hash)]
struct EnvContext {
    home: Option<PathBuf>,
    m2_repo: Option<PathBuf>,
    gradle_user_home: Option<PathBuf>,
    java_home: Option<PathBuf>,
    cargo_home: Option<PathBuf>,
    rust_src_path: Option<PathBuf>,
    virtual_env: Option<PathBuf>,
    conda_prefix: Option<PathBuf>,
    python_path: Vec<PathBuf>,
    python_stdlib: Option<PathBuf>,
    go_mod_cache: Option<PathBuf>,
    go_path: Option<PathBuf>,
    go_root: Option<PathBuf>,
}

impl EnvContext {
    fn from_process_env() -> Self {
        let env_path = |key: &str| {
            std::env::var_os(key)
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
        };
        let home = project_files::home_dir_from_env().or_else(dirs::home_dir);
        let python_path = std::env::var_os("PYTHONPATH")
            .map(|val| std::env::split_paths(&val).filter(|p| !p.as_os_str().is_empty()).collect())
            .unwrap_or_default();
        Self {
            home,
            m2_repo: env_path("M2_REPO"),
            gradle_user_home: env_path("GRADLE_USER_HOME"),
            java_home: env_path("JAVA_HOME"),
            cargo_home: env_path("CARGO_HOME"),
            rust_src_path: env_path("RUST_SRC_PATH"),
            virtual_env: env_path("VIRTUAL_ENV"),
            conda_prefix: env_path("CONDA_PREFIX"),
            python_path,
            python_stdlib: env_path("PYTHON_STDLIB"),
            go_mod_cache: env_path("GOMODCACHE"),
            go_path: env_path("GOPATH"),
            go_root: env_path("GOROOT"),
        }
    }

    fn maven_repo_root(&self) -> Option<PathBuf> {
        if let Some(m2) = self.m2_repo.as_ref().filter(|p| p.is_absolute() && p.is_dir()) {
            return Some(m2.clone());
        }
        let home = self.home.as_ref()?;
        let settings = home.join(".m2/settings.xml");
        if let Ok(xml) = fs::read_to_string(&settings) {
            if let Some(custom) = parse_maven_local_repository(&xml, home) {
                if custom.is_dir() {
                    return Some(custom);
                }
            }
        }
        let default = home.join(".m2/repository");
        default.is_dir().then_some(default)
    }

    fn gradle_cache_root(&self) -> Option<PathBuf> {
        let base = self
            .gradle_user_home
            .clone()
            .filter(|p| p.is_absolute())
            .or_else(|| self.home.as_ref().map(|h| h.join(".gradle")))?;
        let cache = base.join("caches/modules-2/files-2.1");
        cache.is_dir().then_some(cache)
    }

    fn jdk_home(&self) -> Option<PathBuf> {
        if let Some(home) = self
            .java_home
            .as_ref()
            .filter(|p| p.is_absolute() && p.is_dir())
        {
            return Some(home.clone());
        }
        cached_macos_java_home().cloned()
    }

    fn cargo_home(&self) -> Option<PathBuf> {
        self.cargo_home
            .clone()
            .filter(|p| p.is_absolute() && p.is_dir())
            .or_else(|| {
                self.home
                    .as_ref()
                    .map(|h| h.join(".cargo"))
                    .filter(|p| p.is_dir())
            })
    }

    fn go_mod_cache(&self) -> Option<PathBuf> {
        if let Some(cache) = self
            .go_mod_cache
            .as_ref()
            .filter(|p| p.is_absolute() && p.is_dir())
        {
            return Some(cache.clone());
        }
        if let Some(gopath) = self.go_path.as_ref() {
            for entry in std::env::split_paths(gopath) {
                let candidate = entry.join("pkg/mod");
                if candidate.is_dir() {
                    return Some(candidate);
                }
            }
        }
        let default = self.home.as_ref()?.join("go/pkg/mod");
        default.is_dir().then_some(default)
    }

    fn go_stdlib_src(&self) -> Option<PathBuf> {
        if let Some(root) = self.go_root.as_ref() {
            let src = root.join("src");
            if src.is_dir() {
                return Some(src);
            }
        }
        for candidate in [
            "/opt/homebrew/opt/go/libexec/src",
            "/usr/local/opt/go/libexec/src",
            "/usr/local/go/src",
        ] {
            let p = Path::new(candidate);
            if p.is_dir() {
                return Some(p.to_path_buf());
            }
        }
        None
    }
}

fn cached_macos_java_home() -> Option<&'static PathBuf> {
    static JAVA_HOME_CACHE: OnceLock<Option<PathBuf>> = OnceLock::new();
    JAVA_HOME_CACHE
        .get_or_init(|| {
            if !cfg!(target_os = "macos") {
                return None;
            }
            let output = Command::new("/usr/libexec/java_home")
                .stdin(Stdio::null())
                .stderr(Stdio::null())
                .output()
                .ok()?;
            if !output.status.success() {
                return None;
            }
            let path = PathBuf::from(String::from_utf8_lossy(&output.stdout).trim());
            (path.is_absolute() && path.is_dir()).then_some(path)
        })
        .as_ref()
}

fn cached_rustc_sysroot() -> Option<&'static PathBuf> {
    static SYSROOT_CACHE: OnceLock<Option<PathBuf>> = OnceLock::new();
    SYSROOT_CACHE
        .get_or_init(|| {
            let output = Command::new("rustc")
                .args(["--print", "sysroot"])
                .stdin(Stdio::null())
                .stderr(Stdio::null())
                .output()
                .ok()?;
            if !output.status.success() {
                return None;
            }
            let path = PathBuf::from(String::from_utf8_lossy(&output.stdout).trim());
            (path.is_absolute() && path.is_dir()).then_some(path)
        })
        .as_ref()
}

// ---------------------------------------------------------------------------
// Bounded caches (decompile LRU + resolution target LRU)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct DecompileCacheKey {
    jar_path: String,
    entry_path: String,
    jar_stamp: String,
}

#[derive(Debug, Clone)]
struct DecompileCacheEntry {
    key: DecompileCacheKey,
    text: String,
    truncated: bool,
}

#[derive(Debug, Default)]
struct DecompileCache {
    entries: VecDeque<DecompileCacheEntry>,
    total_bytes: usize,
}

impl DecompileCache {
    fn get(&mut self, key: &DecompileCacheKey) -> Option<(String, bool)> {
        let idx = self.entries.iter().position(|e| &e.key == key)?;
        let entry = self.entries.remove(idx)?;
        let result = (entry.text.clone(), entry.truncated);
        self.entries.push_back(entry);
        Some(result)
    }

    fn insert(&mut self, key: DecompileCacheKey, text: String, truncated: bool) {
        let entry_bytes = text.len();
        if entry_bytes > MAX_DECOMPILE_BYTES {
            return;
        }
        if let Some(idx) = self.entries.iter().position(|e| e.key == key) {
            if let Some(old) = self.entries.remove(idx) {
                self.total_bytes = self.total_bytes.saturating_sub(old.text.len());
            }
        }
        while self.entries.len() >= MAX_DECOMPILE_ENTRIES
            || self.total_bytes.saturating_add(entry_bytes) > MAX_DECOMPILE_BYTES
        {
            if let Some(evicted) = self.entries.pop_front() {
                self.total_bytes = self.total_bytes.saturating_sub(evicted.text.len());
            } else {
                break;
            }
        }
        self.total_bytes += entry_bytes;
        self.entries.push_back(DecompileCacheEntry {
            key,
            text,
            truncated,
        });
    }
}

fn decompile_cache() -> &'static Mutex<DecompileCache> {
    static CACHE: OnceLock<Mutex<DecompileCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(DecompileCache::default()))
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct FileStamp {
    len: u64,
    modified_nanos: Option<u128>,
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    #[cfg(unix)]
    ctime_sec: i64,
    #[cfg(unix)]
    ctime_nsec: i64,
}

fn file_stamp(path: &Path) -> Option<FileStamp> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let modified_nanos = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos());
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Some(FileStamp {
            len: meta.len(),
            modified_nanos,
            dev: meta.dev(),
            ino: meta.ino(),
            ctime_sec: meta.ctime(),
            ctime_nsec: meta.ctime_nsec(),
        })
    }
    #[cfg(not(unix))]
    {
        Some(FileStamp {
            len: meta.len(),
            modified_nanos,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct ResolveCacheKey {
    cwd: PathBuf,
    ecosystem: ExternalDependencyEcosystem,
    specifier: String,
    symbol: Option<String>,
    extra_packages: Vec<String>,
    source_path: String,
    env: EnvContext,
}

#[derive(Debug, Clone)]
enum CachedTarget {
    Jar {
        jar_path: PathBuf,
        jar_uri: String,
        symbol: Option<String>,
    },
    File {
        canon_path: PathBuf,
        origin_label: Option<String>,
        symbol: Option<String>,
    },
}

impl CachedTarget {
    fn backing_file_path(&self) -> &Path {
        match self {
            Self::Jar { jar_path, .. } => jar_path,
            Self::File { canon_path, .. } => canon_path,
        }
    }
}

fn make_cached_jar(jar_uri: String) -> Option<CachedTarget> {
    let jar_path = jar_uri
        .strip_prefix("jar:")
        .and_then(|rest| rest.split_once('!'))
        .map(|(p, _)| PathBuf::from(p))?;
    Some(CachedTarget::Jar {
        jar_path,
        jar_uri,
        symbol: None,
    })
}

#[derive(Debug, Clone)]
struct ResolveCacheEntry {
    target: CachedTarget,
    target_stamp: FileStamp,
    watched_files: Vec<(PathBuf, Option<FileStamp>)>,
    cached_at: Instant,
}

impl ResolveCacheEntry {
    fn is_valid_at(&self, now: Instant) -> bool {
        if now.saturating_duration_since(self.cached_at) >= RESOLVE_CACHE_TTL {
            return false;
        }
        if file_stamp(self.target.backing_file_path()).as_ref() != Some(&self.target_stamp) {
            return false;
        }
        self.watched_files
            .iter()
            .all(|(path, expected)| file_stamp(path) == *expected)
    }
}

#[derive(Debug, Default)]
struct ResolveCache {
    entries: VecDeque<(ResolveCacheKey, ResolveCacheEntry)>,
}

impl ResolveCache {
    fn peek(&mut self, key: &ResolveCacheKey) -> Option<ResolveCacheEntry> {
        let idx = self.entries.iter().position(|(k, _)| k == key)?;
        let item = self.entries.remove(idx)?;
        let cloned = item.1.clone();
        self.entries.push_back(item);
        Some(cloned)
    }

    fn insert(&mut self, key: ResolveCacheKey, entry: ResolveCacheEntry) {
        if let Some(idx) = self.entries.iter().position(|(k, _)| k == &key) {
            self.entries.remove(idx);
        }
        while self.entries.len() >= MAX_RESOLVE_CACHE {
            self.entries.pop_front();
        }
        self.entries.push_back((key, entry));
    }

    fn remove(&mut self, key: &ResolveCacheKey) {
        if let Some(idx) = self.entries.iter().position(|(k, _)| k == key) {
            self.entries.remove(idx);
        }
    }
}

fn resolve_cache() -> &'static Mutex<ResolveCache> {
    static CACHE: OnceLock<Mutex<ResolveCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(ResolveCache::default()))
}

fn push_watched_file(
    out: &mut Vec<(PathBuf, Option<FileStamp>)>,
    seen: &mut HashSet<PathBuf>,
    path: PathBuf,
    only_if_exists: bool,
) {
    if out.len() >= MAX_WATCHED_FILES || !seen.insert(path.clone()) {
        return;
    }
    let stamp = file_stamp(&path);
    if only_if_exists && stamp.is_none() {
        return;
    }
    out.push((path, stamp));
}

fn collect_watched_files(
    canon_cwd: &Path,
    query: &ExternalDependencyQuery,
    env: &EnvContext,
) -> Vec<(PathBuf, Option<FileStamp>)> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let is_workspace_source = source_start_dir(canon_cwd, &query.source_path).is_some();
    let search_dirs = collect_manifest_search_dirs(canon_cwd, &query.source_path);
    let node_spec = if query.ecosystem == ExternalDependencyEcosystem::Node {
        parse_node_specifier(&query.specifier).map(|(pkg, _)| {
            let t_pkg = types_pkg_name(&pkg);
            (pkg, t_pkg)
        })
    } else {
        None
    };

    for (idx, dir) in search_dirs.iter().enumerate() {
        let only_if_exists = !is_workspace_source && idx > 0;
        match query.ecosystem {
            ExternalDependencyEcosystem::Jvm => {
                for name in ["pom.xml", "build.gradle", "build.gradle.kts"] {
                    push_watched_file(&mut out, &mut seen, dir.join(name), only_if_exists);
                }
            }
            ExternalDependencyEcosystem::Rust => {
                for name in ["Cargo.toml", "Cargo.lock"] {
                    push_watched_file(&mut out, &mut seen, dir.join(name), only_if_exists);
                }
            }
            ExternalDependencyEcosystem::Python => {
                for name in ["pyproject.toml", "requirements.txt", "poetry.lock", "uv.lock"] {
                    push_watched_file(&mut out, &mut seen, dir.join(name), only_if_exists);
                }
                for venv in [".venv", "venv", ".env", "env"] {
                    push_watched_file(
                        &mut out,
                        &mut seen,
                        dir.join(venv).join("pyvenv.cfg"),
                        only_if_exists,
                    );
                }
            }
            ExternalDependencyEcosystem::Node => {
                for name in [
                    "package.json",
                    "package-lock.json",
                    "pnpm-lock.yaml",
                    "yarn.lock",
                ] {
                    push_watched_file(&mut out, &mut seen, dir.join(name), only_if_exists);
                }
                if let Some((ref pkg_name, ref t_pkg)) = node_spec {
                    push_watched_file(
                        &mut out,
                        &mut seen,
                        dir.join("node_modules").join(pkg_name).join("package.json"),
                        only_if_exists,
                    );
                    push_watched_file(
                        &mut out,
                        &mut seen,
                        dir.join("node_modules")
                            .join("@types")
                            .join(t_pkg)
                            .join("package.json"),
                        only_if_exists,
                    );
                }
            }
            ExternalDependencyEcosystem::Go => {
                for name in ["go.mod", "go.sum"] {
                    push_watched_file(&mut out, &mut seen, dir.join(name), only_if_exists);
                }
            }
        }
    }

    match query.ecosystem {
        ExternalDependencyEcosystem::Jvm => {
            if env.m2_repo.is_none() {
                if let Some(home) = env.home.as_ref() {
                    push_watched_file(&mut out, &mut seen, home.join(".m2/settings.xml"), false);
                }
            }
        }
        ExternalDependencyEcosystem::Python => {
            for env_venv in [env.virtual_env.as_ref(), env.conda_prefix.as_ref()]
                .into_iter()
                .flatten()
            {
                push_watched_file(&mut out, &mut seen, env_venv.join("pyvenv.cfg"), false);
            }
        }
        _ => {}
    }

    out
}

fn append_extra_watched_files(
    watched: &mut Vec<(PathBuf, Option<FileStamp>)>,
    extra_paths: &[PathBuf],
) {
    let mut seen: HashSet<PathBuf> = watched.iter().map(|(p, _)| p.clone()).collect();
    for path in extra_paths {
        push_watched_file(watched, &mut seen, path.clone(), false);
    }
}

// ---------------------------------------------------------------------------
// Public Entry Points
// ---------------------------------------------------------------------------

pub fn resolve_external_dependency(
    cwd: &Path,
    query: &ExternalDependencyQuery,
) -> Result<Option<ResolvedExternalDependency>, ProjectFileError> {
    let env = EnvContext::from_process_env();
    resolve_external_dependency_with_env(cwd, query, &env, true)
}

pub fn read_jar_entry(cwd: &Path, raw: &str) -> Result<WorkspaceFileContent, ProjectFileError> {
    let env = EnvContext::from_process_env();
    read_jar_entry_with_env(cwd, raw, &env)
}

fn resolve_external_dependency_with_env(
    cwd: &Path,
    query: &ExternalDependencyQuery,
    env: &EnvContext,
    use_cache: bool,
) -> Result<Option<ResolvedExternalDependency>, ProjectFileError> {
    let canon_cwd = canonicalize_cwd(cwd)?;
    let specifier = query.specifier.trim();
    if specifier.is_empty() || specifier.len() > 512 || specifier.contains('\0') {
        return Ok(None);
    }

    let trimmed_symbol = query
        .symbol
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let cache_key = ResolveCacheKey {
        cwd: canon_cwd.clone(),
        ecosystem: query.ecosystem.clone(),
        specifier: specifier.to_string(),
        symbol: trimmed_symbol.map(String::from),
        extra_packages: query.extra_packages.clone().unwrap_or_default(),
        source_path: query.source_path.clone(),
        env: env.clone(),
    };

    if use_cache {
        let cached_entry = resolve_cache()
            .lock()
            .ok()
            .and_then(|mut cache| cache.peek(&cache_key));
        if let Some(entry) = cached_entry {
            if entry.is_valid_at(Instant::now()) {
                match materialize_cached_target(
                    &canon_cwd,
                    Some(entry.target),
                    &query.ecosystem,
                    trimmed_symbol,
                    env,
                ) {
                    Ok(Some(resolved)) => return Ok(Some(resolved)),
                    Ok(None) | Err(_) => {
                        if let Ok(mut cache) = resolve_cache().lock() {
                            cache.remove(&cache_key);
                        }
                    }
                }
            } else if let Ok(mut cache) = resolve_cache().lock() {
                cache.remove(&cache_key);
            }
        }
    }

    let base_watched = if use_cache {
        collect_watched_files(&canon_cwd, query, env)
    } else {
        Vec::new()
    };
    let mut extra_watched = Vec::new();

    let resolved_target = match query.ecosystem {
        ExternalDependencyEcosystem::Jvm => {
            let (target, pom_paths) = resolve_jvm_target(&canon_cwd, query, env);
            extra_watched = pom_paths;
            target
        }
        ExternalDependencyEcosystem::Rust => resolve_rust_target(&canon_cwd, query, env),
        ExternalDependencyEcosystem::Python => resolve_python_target(&canon_cwd, query, env),
        ExternalDependencyEcosystem::Node => resolve_node_target(&canon_cwd, query),
        ExternalDependencyEcosystem::Go => resolve_go_target(&canon_cwd, query, env),
    };

    let Some(target) = resolved_target else {
        if use_cache {
            if let Ok(mut cache) = resolve_cache().lock() {
                cache.remove(&cache_key);
            }
        }
        return Ok(None);
    };

    let target_stamp = if use_cache {
        file_stamp(target.backing_file_path())
    } else {
        None
    };

    let materialized = materialize_cached_target(
        &canon_cwd,
        Some(target.clone()),
        &query.ecosystem,
        trimmed_symbol,
        env,
    )?;

    if let Some(resolved) = materialized {
        if use_cache {
            if let Some(stamp) = target_stamp {
                let mut watched_files = base_watched;
                append_extra_watched_files(&mut watched_files, &extra_watched);
                if let Ok(mut cache) = resolve_cache().lock() {
                    cache.insert(
                        cache_key,
                        ResolveCacheEntry {
                            target,
                            target_stamp: stamp,
                            watched_files,
                            cached_at: Instant::now(),
                        },
                    );
                }
            }
        }
        return Ok(Some(resolved));
    }

    if use_cache {
        if let Ok(mut cache) = resolve_cache().lock() {
            cache.remove(&cache_key);
        }
    }
    Ok(None)
}

fn materialize_cached_target(
    canon_cwd: &Path,
    target: Option<CachedTarget>,
    ecosystem: &ExternalDependencyEcosystem,
    symbol: Option<&str>,
    env: &EnvContext,
) -> Result<Option<ResolvedExternalDependency>, ProjectFileError> {
    let Some(target) = target else {
        return Ok(None);
    };
    let (content, target_symbol) = match target {
        CachedTarget::Jar {
            jar_uri, symbol, ..
        } => (read_jar_entry_with_env(canon_cwd, &jar_uri, env)?, symbol),
        CachedTarget::File {
            canon_path,
            origin_label,
            symbol,
        } => {
            if !canon_path.is_file() {
                return Ok(None);
            }
            (
                read_external_dependency_file(canon_cwd, &canon_path, origin_label)?,
                symbol,
            )
        }
    };
    let lookup_symbol = target_symbol
        .as_deref()
        .or(symbol)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let line = match (lookup_symbol, content.content.as_deref()) {
        (Some(sym), Some(text)) => find_symbol_line(ecosystem, text, sym),
        _ => None,
    };
    Ok(Some(ResolvedExternalDependency {
        path: content.path.clone(),
        content,
        line,
    }))
}

// ---------------------------------------------------------------------------
// Workspace Manifest Discovery (Single-Repo & Multi-Repo)
// ---------------------------------------------------------------------------

fn source_start_dir(canon_cwd: &Path, source_path: &str) -> Option<PathBuf> {
    let trimmed = source_path.trim();
    if trimmed.is_empty() || trimmed.starts_with("jar:") || trimmed.starts_with("jdk:/") {
        return None;
    }
    if let Some(ext) = trimmed.strip_prefix("external:") {
        let p = Path::new(ext);
        if let Ok(canon) = fs::canonicalize(p) {
            if canon.starts_with(canon_cwd) {
                return canon.parent().map(Path::to_path_buf);
            }
        }
        return None;
    }
    let normalized = trimmed.replace('\\', "/");
    let mut clean = PathBuf::new();
    for comp in Path::new(&normalized).components() {
        match comp {
            Component::Normal(seg) => clean.push(seg),
            Component::CurDir => {}
            _ => return None,
        }
    }
    let full = canon_cwd.join(&clean);
    let mut dir = full.parent().unwrap_or(canon_cwd).to_path_buf();
    while !dir.exists() && dir.starts_with(canon_cwd) {
        if let Some(parent) = dir.parent() {
            dir = parent.to_path_buf();
        } else {
            break;
        }
    }
    if dir.starts_with(canon_cwd) && dir.is_dir() {
        Some(dir)
    } else {
        Some(canon_cwd.to_path_buf())
    }
}

/// Collects candidate directories starting from `source_path`'s parent walking UP to `canon_cwd`.
/// When `source_path` is a virtual path (e.g. `jar:`), also scans up to 2 directory levels under
/// `canon_cwd` so multi-repo workspaces still discover manifests.
fn collect_manifest_search_dirs(canon_cwd: &Path, source_path: &str) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut seen = HashSet::new();
    if let Some(start) = source_start_dir(canon_cwd, source_path) {
        let mut cur = start.as_path();
        loop {
            if seen.insert(cur.to_path_buf()) {
                dirs.push(cur.to_path_buf());
            }
            if cur == canon_cwd {
                break;
            }
            match cur.parent() {
                Some(parent) if parent.starts_with(canon_cwd) => cur = parent,
                _ => break,
            }
        }
    } else {
        if seen.insert(canon_cwd.to_path_buf()) {
            dirs.push(canon_cwd.to_path_buf());
        }
        // Depth 1 and 2 scan for multi-repo workspaces when navigating from a virtual path.
        if let Ok(level1) = fs::read_dir(canon_cwd) {
            for e1 in level1.flatten() {
                let p1 = e1.path();
                if !e1.file_type().is_ok_and(|t| t.is_dir()) {
                    continue;
                }
                if is_ignored_scan_dir(&p1) {
                    continue;
                }
                if seen.insert(p1.clone()) {
                    dirs.push(p1.clone());
                }
                if let Ok(level2) = fs::read_dir(&p1) {
                    for e2 in level2.flatten() {
                        let p2 = e2.path();
                        if !e2.file_type().is_ok_and(|t| t.is_dir()) || is_ignored_scan_dir(&p2) {
                            continue;
                        }
                        if seen.insert(p2.clone()) {
                            dirs.push(p2);
                        }
                    }
                }
            }
        }
    }
    dirs
}

fn is_ignored_scan_dir(path: &Path) -> bool {
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
    name.is_empty()
        || name.starts_with('.')
        || matches!(
            name,
            "node_modules" | "target" | "dist" | "build" | "out" | "vendor"
        )
}

// ---------------------------------------------------------------------------
// A. Pure-Rust Zero-Subprocess ZIP Central Directory Scanner
// ---------------------------------------------------------------------------

fn zip_scan_cd<F>(jar_path: &Path, mut on_entry: F) -> std::io::Result<()>
where
    F: FnMut(&str) -> bool,
{
    let mut file = File::open(jar_path)?;
    let file_len = file.metadata()?.len();
    if file_len < 22 {
        return Ok(());
    }

    let tail_start = file_len.saturating_sub(MAX_ZIP_EOCD_TAIL);
    let tail_len = (file_len - tail_start) as usize;
    file.seek(SeekFrom::Start(tail_start))?;
    let mut tail = vec![0u8; tail_len];
    file.read_exact(&mut tail)?;

    let mut eocd_pos = None;
    let mut i = tail_len.saturating_sub(22);
    loop {
        if tail[i..i + 4] == [0x50, 0x4b, 0x05, 0x06] {
            let comment_len = u16::from_le_bytes([tail[i + 20], tail[i + 21]]) as usize;
            if i + 22 + comment_len == tail_len {
                eocd_pos = Some(i);
                break;
            }
        }
        if i == 0 {
            break;
        }
        i -= 1;
    }

    let Some(pos) = eocd_pos else {
        return Ok(());
    };

    let total_entries = u16::from_le_bytes([tail[pos + 10], tail[pos + 11]]);
    let cd_size = u32::from_le_bytes([tail[pos + 12], tail[pos + 13], tail[pos + 14], tail[pos + 15]]);
    let cd_offset = u32::from_le_bytes([tail[pos + 16], tail[pos + 17], tail[pos + 18], tail[pos + 19]]);

    // Skip Zip64 or malformed/oversized central directories cleanly.
    if total_entries == u16::MAX || cd_size == u32::MAX || cd_offset == u32::MAX {
        return Ok(());
    }
    let cd_size_usize = cd_size as usize;
    if cd_size_usize == 0 || cd_size_usize > MAX_ZIP_CD_BYTES {
        return Ok(());
    }
    if (cd_offset as u64).saturating_add(cd_size as u64) > file_len {
        return Ok(());
    }

    file.seek(SeekFrom::Start(cd_offset as u64))?;
    let mut cd = vec![0u8; cd_size_usize];
    file.read_exact(&mut cd)?;

    let mut offset = 0usize;
    while offset + 46 <= cd.len() {
        if cd[offset..offset + 4] != [0x50, 0x4b, 0x01, 0x02] {
            break;
        }
        let name_len = u16::from_le_bytes([cd[offset + 28], cd[offset + 29]]) as usize;
        let extra_len = u16::from_le_bytes([cd[offset + 30], cd[offset + 31]]) as usize;
        let comment_len = u16::from_le_bytes([cd[offset + 32], cd[offset + 33]]) as usize;
        let name_start = offset + 46;
        let Some(name_end) = name_start.checked_add(name_len) else {
            break;
        };
        let Some(next) = name_end
            .checked_add(extra_len)
            .and_then(|v| v.checked_add(comment_len))
        else {
            break;
        };
        if next > cd.len() {
            break;
        }
        if let Ok(name) = std::str::from_utf8(&cd[name_start..name_end]) {
            if on_entry(name) {
                break;
            }
        }
        offset = next;
    }
    Ok(())
}

pub(crate) fn zip_has_entry(jar_path: &Path, target: &str) -> bool {
    let mut found = false;
    let _ = zip_scan_cd(jar_path, |name| {
        if name == target {
            found = true;
            true
        } else {
            false
        }
    });
    found
}

fn zip_matching_entries<F>(jar_path: &Path, predicate: F, limit: usize) -> Vec<String>
where
    F: Fn(&str) -> bool,
{
    let mut out = Vec::new();
    let _ = zip_scan_cd(jar_path, |name| {
        if predicate(name) {
            out.push(name.to_string());
            if out.len() >= limit {
                return true;
            }
        }
        false
    });
    out
}

// ---------------------------------------------------------------------------
// B. JVM (Java / Kotlin) Maven & Gradle External Dependency Resolution
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct MavenCoord {
    group_id: String,
    artifact_id: String,
    version: Option<String>,
}

fn strip_xml_comments(xml: &str) -> String {
    let mut out = String::with_capacity(xml.len());
    let mut rest = xml;
    while let Some(start) = rest.find("<!--") {
        out.push_str(&rest[..start]);
        if let Some(end) = rest[start + 4..].find("-->") {
            rest = &rest[start + 4 + end + 3..];
        } else {
            return out;
        }
    }
    out.push_str(rest);
    out
}

fn extract_xml_tag<'a>(xml: &'a str, tag: &str) -> Option<&'a str> {
    let open = format!("<{tag}");
    let close = format!("</{tag}>");
    let mut search = xml;
    while let Some(start) = search.find(&open) {
        let after_tag = &search[start + open.len()..];
        let Some(first_ch) = after_tag.chars().next() else {
            break;
        };
        if first_ch == '>' || first_ch.is_ascii_whitespace() {
            let Some(gt) = after_tag.find('>') else {
                break;
            };
            if after_tag[..gt].trim_end().ends_with('/') {
                search = &after_tag[gt + 1..];
                continue;
            }
            let body = &after_tag[gt + 1..];
            if let Some(end) = body.find(&close) {
                return Some(body[..end].trim());
            }
            break;
        }
        search = after_tag;
    }
    None
}

fn extract_all_xml_blocks<'a>(xml: &'a str, tag: &str) -> Vec<&'a str> {
    let open = format!("<{tag}");
    let close = format!("</{tag}>");
    let mut blocks = Vec::new();
    let mut search = xml;
    while let Some(start) = search.find(&open) {
        let after_tag = &search[start + open.len()..];
        let Some(first_ch) = after_tag.chars().next() else {
            break;
        };
        if first_ch == '>' || first_ch.is_ascii_whitespace() {
            let Some(gt) = after_tag.find('>') else {
                break;
            };
            if after_tag[..gt].trim_end().ends_with('/') {
                search = &after_tag[gt + 1..];
                continue;
            }
            let body = &after_tag[gt + 1..];
            if let Some(end) = body.find(&close) {
                blocks.push(&body[..end]);
                search = &body[end + close.len()..];
                continue;
            }
            break;
        }
        search = after_tag;
    }
    blocks
}

fn remove_xml_blocks(xml: &str, tag: &str) -> String {
    let open = format!("<{tag}");
    let close = format!("</{tag}>");
    let mut out = String::with_capacity(xml.len());
    let mut search = xml;
    while let Some(start) = search.find(&open) {
        let after_tag = &search[start + open.len()..];
        let valid_start = after_tag
            .chars()
            .next()
            .is_some_and(|c| c == '>' || c.is_ascii_whitespace());
        if !valid_start {
            out.push_str(&search[..start + open.len()]);
            search = after_tag;
            continue;
        }
        out.push_str(&search[..start]);
        if let Some(gt) = after_tag.find('>') {
            let body = &after_tag[gt + 1..];
            if after_tag[..gt].trim_end().ends_with('/') {
                search = body;
                continue;
            }
            if let Some(end) = body.find(&close) {
                search = &body[end + close.len()..];
                continue;
            }
        }
        return out;
    }
    out.push_str(search);
    out
}

fn parse_maven_local_repository(xml: &str, home: &Path) -> Option<PathBuf> {
    let clean = strip_xml_comments(xml);
    let raw = extract_xml_tag(&clean, "localRepository")?.trim();
    if raw.is_empty() {
        return None;
    }
    let home_str = home.to_string_lossy();
    let expanded = raw.replace("${user.home}", &home_str);
    let path = if let Some(rest) = expanded.strip_prefix("~/") {
        home.join(rest)
    } else {
        PathBuf::from(expanded)
    };
    path.is_absolute().then_some(path)
}

fn parse_pom_properties(clean_xml: &str, props: &mut HashMap<String, String>) {
    if let Some(parent_block) = extract_xml_tag(clean_xml, "parent") {
        if let Some(v) = extract_xml_tag(parent_block, "version") {
            props.insert("project.parent.version".to_string(), v.to_string());
            props
                .entry("project.version".to_string())
                .or_insert_with(|| v.to_string());
        }
        if let Some(g) = extract_xml_tag(parent_block, "groupId") {
            props.insert("project.parent.groupId".to_string(), g.to_string());
            props
                .entry("project.groupId".to_string())
                .or_insert_with(|| g.to_string());
        }
    }

    let without_sections = remove_xml_blocks(
        &remove_xml_blocks(
            &remove_xml_blocks(clean_xml, "dependencies"),
            "dependencyManagement",
        ),
        "parent",
    );
    if let Some(v) = extract_xml_tag(&without_sections, "version") {
        props.insert("project.version".to_string(), v.to_string());
    }
    if let Some(g) = extract_xml_tag(&without_sections, "groupId") {
        props.insert("project.groupId".to_string(), g.to_string());
    }

    for block in extract_all_xml_blocks(clean_xml, "properties") {
        let mut cursor = block;
        while let Some(lt) = cursor.find('<') {
            let rest = &cursor[lt + 1..];
            let Some(gt) = rest.find('>') else {
                break;
            };
            let tag_header = rest[..gt].trim();
            if tag_header.starts_with('/') || tag_header.starts_with('?') || tag_header.ends_with('/')
            {
                cursor = &rest[gt + 1..];
                continue;
            }
            let tag_name = tag_header.split_whitespace().next().unwrap_or("");
            if tag_name.is_empty() {
                cursor = &rest[gt + 1..];
                continue;
            }
            let close = format!("</{tag_name}>");
            let body = &rest[gt + 1..];
            if let Some(end) = body.find(&close) {
                let val = body[..end].trim();
                if !val.contains('<') {
                    props.insert(tag_name.to_string(), val.to_string());
                }
                cursor = &body[end + close.len()..];
            } else {
                cursor = body;
            }
        }
    }
}

fn resolve_maven_props(raw: &str, props: &HashMap<String, String>) -> String {
    let mut current = raw.trim().to_string();
    for _ in 0..4 {
        if !current.contains("${") {
            break;
        }
        let mut next = String::with_capacity(current.len());
        let mut rest = current.as_str();
        let mut changed = false;
        while let Some(start) = rest.find("${") {
            next.push_str(&rest[..start]);
            let after = &rest[start + 2..];
            if let Some(end) = after.find('}') {
                let key = &after[..end];
                if let Some(val) = props.get(key) {
                    next.push_str(val);
                    changed = true;
                } else {
                    next.push_str(&rest[start..start + 2 + end + 1]);
                }
                rest = &after[end + 1..];
            } else {
                next.push_str(&rest[start..]);
                rest = "";
                break;
            }
        }
        next.push_str(rest);
        current = next;
        if !changed {
            break;
        }
    }
    current
}

fn is_valid_maven_token(s: &str) -> bool {
    !s.is_empty()
        && !s.contains("${")
        && !s.contains("..")
        && !s.contains('/')
        && !s.contains('\\')
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}

fn parse_pom_dependencies_block(
    block: &str,
    props: &HashMap<String, String>,
) -> Vec<MavenCoord> {
    let mut out = Vec::new();
    for dep in extract_all_xml_blocks(block, "dependency") {
        let Some(raw_g) = extract_xml_tag(dep, "groupId") else {
            continue;
        };
        let Some(raw_a) = extract_xml_tag(dep, "artifactId") else {
            continue;
        };
        let g = resolve_maven_props(raw_g, props);
        let a = resolve_maven_props(raw_a, props);
        if !is_valid_maven_token(&g) || !is_valid_maven_token(&a) {
            continue;
        }
        let version = extract_xml_tag(dep, "version")
            .map(|v| resolve_maven_props(v, props))
            .filter(|v| is_valid_maven_token(v));
        out.push(MavenCoord {
            group_id: g,
            artifact_id: a,
            version,
        });
    }
    out
}

fn parse_gradle_coords(text: &str) -> Vec<MavenCoord> {
    let mut coords = Vec::new();
    let mut seen = HashSet::new();
    for quote in ['"', '\''] {
        let mut rest = text;
        while let Some(start) = rest.find(quote) {
            let after = &rest[start + 1..];
            let Some(end) = after.find(quote) else {
                break;
            };
            let literal = &after[..end];
            rest = &after[end + 1..];
            if literal.contains('$') || literal.contains(' ') || literal.len() > 200 {
                continue;
            }
            let parts: Vec<&str> = literal.split(':').collect();
            if parts.len() == 2 || parts.len() == 3 {
                let g = parts[0];
                let a = parts[1];
                let v = parts.get(2).copied().filter(|s| !s.is_empty());
                if g.contains('.')
                    && is_valid_maven_token(g)
                    && is_valid_maven_token(a)
                    && v.map_or(true, is_valid_maven_token)
                {
                    let coord = MavenCoord {
                        group_id: g.to_string(),
                        artifact_id: a.to_string(),
                        version: v.map(String::from),
                    };
                    if seen.insert(coord.clone()) {
                        coords.push(coord);
                    }
                }
            }
        }
    }
    coords
}

fn collect_jvm_coordinates(canon_cwd: &Path, source_path: &str) -> (Vec<MavenCoord>, Vec<PathBuf>) {
    let search_dirs = collect_manifest_search_dirs(canon_cwd, source_path);
    // Collect pom.xml chain (nearest first, plus any explicit <parent><relativePath>)
    let mut pom_paths = Vec::new();
    let mut seen_poms = HashSet::new();
    for dir in &search_dirs {
        let pom = dir.join("pom.xml");
        if pom.is_file() && seen_poms.insert(pom.clone()) {
            pom_paths.push(pom);
        }
    }

    // Follow <parent><relativePath> up to 4 hops while staying inside canon_cwd
    let mut idx = 0;
    while idx < pom_paths.len() && pom_paths.len() < 16 {
        let current_pom = pom_paths[idx].clone();
        idx += 1;
        let Ok(raw) = fs::read_to_string(&current_pom) else {
            continue;
        };
        let clean = strip_xml_comments(&raw);
        if let Some(parent_block) = extract_xml_tag(&clean, "parent") {
            let rel = extract_xml_tag(parent_block, "relativePath").unwrap_or("../pom.xml");
            if !rel.is_empty() {
                if let Some(base_dir) = current_pom.parent() {
                    let candidate = base_dir.join(rel);
                    let candidate = if candidate.is_dir() {
                        candidate.join("pom.xml")
                    } else {
                        candidate
                    };
                    if let Ok(canon) = fs::canonicalize(&candidate) {
                        if canon.starts_with(canon_cwd) && canon.is_file() && seen_poms.insert(canon.clone())
                        {
                            pom_paths.push(canon);
                        }
                    }
                }
            }
        }
    }

    // Build effective properties before interpolating inherited dependencies.
    let mut props: HashMap<String, String> = HashMap::new();
    let mut managed_versions: HashMap<(String, String), String> = HashMap::new();
    let mut direct_deps: Vec<MavenCoord> = Vec::new();
    let mut managed_deps: Vec<MavenCoord> = Vec::new();

    let poms: Vec<String> = pom_paths
        .iter()
        .filter_map(|pom| fs::read_to_string(pom).ok())
        .map(|raw| strip_xml_comments(&raw))
        .collect();
    for clean in poms.iter().rev() {
        parse_pom_properties(&clean, &mut props);
    }

    // Nearest child management and explicit dependencies take precedence.
    for clean in &poms {
        for dm in extract_all_xml_blocks(&clean, "dependencyManagement") {
            for dep in parse_pom_dependencies_block(dm, &props) {
                if let Some(ref v) = dep.version {
                    managed_versions
                        .entry((dep.group_id.clone(), dep.artifact_id.clone()))
                        .or_insert_with(|| v.clone());
                }
                managed_deps.push(dep);
            }
        }
    }

    for clean in &poms {
        let without_dm = remove_xml_blocks(&clean, "dependencyManagement");
        for deps_block in extract_all_xml_blocks(&without_dm, "dependencies") {
            for mut dep in parse_pom_dependencies_block(deps_block, &props) {
                if dep.version.is_none() {
                    dep.version = managed_versions
                        .get(&(dep.group_id.clone(), dep.artifact_id.clone()))
                        .cloned();
                }
                direct_deps.push(dep);
            }
        }
    }

    // Also parse build.gradle / build.gradle.kts along search dirs.
    for dir in &search_dirs {
        for filename in ["build.gradle", "build.gradle.kts"] {
            let p = dir.join(filename);
            if let Ok(text) = fs::read_to_string(&p) {
                direct_deps.extend(parse_gradle_coords(&text));
            }
        }
    }

    // Combine direct deps first, then managed deps as fallback, deduplicating while preferring versioned entries.
    let mut combined: Vec<MavenCoord> = Vec::new();
    let mut seen_ga: HashMap<(String, String), usize> = HashMap::new();
    for coord in direct_deps.into_iter().chain(managed_deps.into_iter()) {
        let key = (coord.group_id.clone(), coord.artifact_id.clone());
        if let Some(&existing_idx) = seen_ga.get(&key) {
            if combined[existing_idx].version.is_none() && coord.version.is_some() {
                combined[existing_idx].version = coord.version;
            }
        } else {
            seen_ga.insert(key, combined.len());
            combined.push(coord);
        }
    }
    (combined, pom_paths)
}

fn build_jvm_candidates(specifier: &str, extra_packages: Option<&[String]>) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let raw = specifier.trim().trim_matches('/');
    if raw.is_empty() {
        return out;
    }

    let cleaned = raw
        .strip_suffix(".java")
        .or_else(|| raw.strip_suffix(".kt"))
        .or_else(|| raw.strip_suffix(".class"))
        .unwrap_or(raw);

    if cleaned.contains('/') || cleaned.contains('.') {
        let sep = if cleaned.contains('/') { '/' } else { '.' };
        let segs: Vec<&str> = cleaned.split(sep).collect();
        if segs.len() >= 2 && segs.iter().all(|s| is_java_identifier(s)) {
            let joined = segs.join("/");
            if seen.insert(joined.clone()) {
                out.push(joined);
            }
        }
        return out;
    }

    if !is_java_identifier(cleaned) {
        return out;
    }

    if let Some(pkgs) = extra_packages {
        for pkg in pkgs {
            let trimmed = pkg.trim().trim_matches('/').trim_matches('.');
            if trimmed.is_empty() {
                continue;
            }
            let sep = if trimmed.contains('/') { '/' } else { '.' };
            let segs: Vec<&str> = trimmed.split(sep).collect();
            if !segs.is_empty() && segs.iter().all(|s| is_java_identifier(s)) {
                let candidate = format!("{}/{cleaned}", segs.join("/"));
                if seen.insert(candidate.clone()) {
                    out.push(candidate);
                }
            }
        }
    }
    out
}

fn version_sort_key(ver: &str) -> Vec<(u8, u64, String)> {
    ver.split(['.', '-', '_'])
        .map(|part| match part.parse::<u64>() {
            Ok(n) => (1, n, String::new()),
            Err(_) => (0, 0, part.to_ascii_lowercase()),
        })
        .collect()
}

fn sort_version_dirs_desc(dirs: &mut [PathBuf]) {
    dirs.sort_by(|a, b| {
        let ka = version_sort_key(a.file_name().and_then(|n| n.to_str()).unwrap_or(""));
        let kb = version_sort_key(b.file_name().and_then(|n| n.to_str()).unwrap_or(""));
        kb.cmp(&ka)
    });
}

fn coord_match_rank(coord: &MavenCoord, candidates: &[String]) -> u8 {
    let group_path = coord.group_id.replace('.', "/");
    let group_segs: Vec<&str> = group_path.split('/').collect();
    let mut best = 3u8;
    for cand in candidates {
        let pkg = cand.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
        if pkg == group_path || pkg.starts_with(&format!("{group_path}/")) {
            return 0;
        }
        let shared = pkg
            .split('/')
            .zip(group_segs.iter().copied())
            .take_while(|(a, b)| a == b)
            .count();
        if shared >= 2 {
            best = best.min(1);
        } else if shared == 1 {
            best = best.min(2);
        }
    }
    best
}

fn find_candidate_in_sources_jar(jar: &Path, candidates: &[String]) -> Option<String> {
    if !jar.is_file() {
        return None;
    }
    let mut wanted: HashSet<String> = HashSet::new();
    for cand in candidates {
        wanted.insert(format!("{cand}.java"));
        wanted.insert(format!("{cand}.kt"));
    }
    let mut found = None;
    let _ = zip_scan_cd(jar, |entry| {
        if wanted.contains(entry) {
            found = Some(entry.to_string());
            true
        } else {
            false
        }
    });
    found
}

fn find_candidate_in_class_jar(jar: &Path, candidates: &[String]) -> Option<String> {
    if !jar.is_file() {
        return None;
    }
    let mut wanted: HashSet<String> = HashSet::new();
    for cand in candidates {
        wanted.insert(format!("{cand}.class"));
    }
    let mut found = None;
    let _ = zip_scan_cd(jar, |entry| {
        if wanted.contains(entry) {
            found = Some(entry.to_string());
            true
        } else {
            false
        }
    });
    found
}

fn make_jar_uri(jar: &Path, entry: &str) -> Option<String> {
    let canon = fs::canonicalize(jar).ok()?;
    Some(format!("jar:{}!{}", to_posix_rel(&canon), entry))
}

fn check_maven_version_dir(
    ver_dir: &Path,
    artifact_id: &str,
    version: &str,
    candidates: &[String],
) -> Option<String> {
    let sources_jar = ver_dir.join(format!("{artifact_id}-{version}-sources.jar"));
    if let Some(entry) = find_candidate_in_sources_jar(&sources_jar, candidates) {
        return make_jar_uri(&sources_jar, &entry);
    }
    let class_jar = ver_dir.join(format!("{artifact_id}-{version}.jar"));
    if let Some(entry) = find_candidate_in_class_jar(&class_jar, candidates) {
        return make_jar_uri(&class_jar, &entry);
    }
    None
}

fn check_gradle_version_dir(ver_dir: &Path, candidates: &[String]) -> Option<String> {
    let mut sources_jars = Vec::new();
    let mut class_jars = Vec::new();
    let Ok(hash_dirs) = fs::read_dir(ver_dir) else {
        return None;
    };
    for hash_entry in hash_dirs.flatten() {
        if !hash_entry.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        let Ok(files) = fs::read_dir(hash_entry.path()) else {
            continue;
        };
        for file_entry in files.flatten() {
            let path = file_entry.path();
            let name = file_entry.file_name().to_string_lossy().into_owned();
            if !name.ends_with(".jar") || is_skippable_aux_jar(&name) {
                continue;
            }
            if name.ends_with("-sources.jar") {
                sources_jars.push(path);
            } else {
                class_jars.push(path);
            }
        }
    }
    for jar in &sources_jars {
        if let Some(entry) = find_candidate_in_sources_jar(jar, candidates) {
            return make_jar_uri(jar, &entry);
        }
    }
    for jar in &class_jars {
        if let Some(entry) = find_candidate_in_class_jar(jar, candidates) {
            return make_jar_uri(jar, &entry);
        }
    }
    None
}

fn is_skippable_aux_jar(name: &str) -> bool {
    name.ends_with("-javadoc.jar")
        || name.ends_with("-tests.jar")
        || name.ends_with("-test-sources.jar")
        || name.ends_with("-test-javadoc.jar")
}

fn check_sibling_sources_jar(class_jar: &Path, class_entry: &str) -> Option<String> {
    let stem = class_entry.strip_suffix(".class")?;
    let candidates = vec![stem.to_string()];
    let name = class_jar.file_name()?.to_str()?;
    let base = name.strip_suffix(".jar")?;
    let sibling = class_jar.with_file_name(format!("{base}-sources.jar"));
    if let Some(entry) = find_candidate_in_sources_jar(&sibling, &candidates) {
        return make_jar_uri(&sibling, &entry);
    }
    // Gradle layout: <ver>/<hash1>/<name>.jar and <ver>/<hash2>/<name>-sources.jar
    if let Some(ver_dir) = class_jar.parent().and_then(Path::parent) {
        if let Ok(entries) = fs::read_dir(ver_dir) {
            for e in entries.flatten() {
                if !e.file_type().is_ok_and(|t| t.is_dir()) {
                    continue;
                }
                let candidate_sources = e.path().join(format!("{base}-sources.jar"));
                if let Some(entry) = find_candidate_in_sources_jar(&candidate_sources, &candidates) {
                    return make_jar_uri(&candidate_sources, &entry);
                }
            }
        }
    }
    None
}

fn collect_m2_jars_under(
    root: &Path,
    sources_out: &mut Vec<PathBuf>,
    classes_out: &mut Vec<PathBuf>,
    budget: &mut usize,
) {
    if *budget == 0 || !root.is_dir() {
        return;
    }
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        if *budget == 0 {
            break;
        }
        let Ok(rd) = fs::read_dir(&dir) else {
            continue;
        };
        let mut subdirs = Vec::new();
        let mut local_sources = Vec::new();
        let mut local_classes = Vec::new();
        for entry in rd.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            let path = entry.path();
            if ft.is_dir() {
                subdirs.push(path);
            } else if ft.is_file() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if !name.ends_with(".jar") || is_skippable_aux_jar(&name) {
                    continue;
                }
                if name.ends_with("-sources.jar") {
                    local_sources.push(path);
                } else {
                    local_classes.push(path);
                }
            }
        }
        for jar in local_sources {
            if *budget == 0 {
                break;
            }
            sources_out.push(jar);
            *budget -= 1;
        }
        for jar in local_classes {
            if *budget == 0 {
                break;
            }
            classes_out.push(jar);
            *budget -= 1;
        }
        // Push subdirs so newer version directories are popped first (LIFO stack -> sort asc so desc is popped first).
        subdirs.sort_by(|a, b| {
            let ka = version_sort_key(a.file_name().and_then(|n| n.to_str()).unwrap_or(""));
            let kb = version_sort_key(b.file_name().and_then(|n| n.to_str()).unwrap_or(""));
            ka.cmp(&kb)
        });
        stack.extend(subdirs);
    }
}

fn resolve_jvm_target(
    canon_cwd: &Path,
    query: &ExternalDependencyQuery,
    env: &EnvContext,
) -> (Option<CachedTarget>, Vec<PathBuf>) {
    let candidates = build_jvm_candidates(&query.specifier, query.extra_packages.as_deref());
    if candidates.is_empty() {
        return (None, Vec::new());
    }

    let m2_root = env.maven_repo_root();
    let gradle_root = env.gradle_cache_root();

    // Tier 1: Manifest coordinates (pom.xml / build.gradle / build.gradle.kts)
    let (mut coords, pom_paths) = collect_jvm_coordinates(canon_cwd, &query.source_path);
    coords.sort_by_key(|c| coord_match_rank(c, &candidates));

    let mut visited_jars: HashSet<PathBuf> = HashSet::new();
    for coord in &coords {
        if let Some(m2) = m2_root.as_ref() {
            let artifact_dir = m2
                .join(coord.group_id.replace('.', "/"))
                .join(&coord.artifact_id);
            if artifact_dir.is_dir() {
                if let Some(ver) = coord.version.as_deref() {
                    let ver_dir = artifact_dir.join(ver);
                    if ver_dir.is_dir() {
                        if let Some(uri) =
                            check_maven_version_dir(&ver_dir, &coord.artifact_id, ver, &candidates)
                        {
                            return (make_cached_jar(uri), pom_paths);
                        }
                        visited_jars.insert(ver_dir);
                    }
                } else if let Ok(rd) = fs::read_dir(&artifact_dir) {
                    let mut vdirs: Vec<PathBuf> = rd
                        .flatten()
                        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
                        .map(|e| e.path())
                        .collect();
                    sort_version_dirs_desc(&mut vdirs);
                    for ver_dir in vdirs.into_iter().take(3) {
                        let ver_name = ver_dir
                            .file_name()
                            .and_then(|n| n.to_str())
                            .unwrap_or("");
                        if let Some(uri) = check_maven_version_dir(
                            &ver_dir,
                            &coord.artifact_id,
                            ver_name,
                            &candidates,
                        ) {
                            return (make_cached_jar(uri), pom_paths);
                        }
                        visited_jars.insert(ver_dir);
                    }
                }
            }
        }

        if let Some(gradle) = gradle_root.as_ref() {
            let artifact_dir = gradle.join(&coord.group_id).join(&coord.artifact_id);
            if artifact_dir.is_dir() {
                if let Some(ver) = coord.version.as_deref() {
                    let ver_dir = artifact_dir.join(ver);
                    if ver_dir.is_dir() {
                        if let Some(uri) = check_gradle_version_dir(&ver_dir, &candidates) {
                            return (make_cached_jar(uri), pom_paths);
                        }
                    }
                } else if let Ok(rd) = fs::read_dir(&artifact_dir) {
                    let mut vdirs: Vec<PathBuf> = rd
                        .flatten()
                        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
                        .map(|e| e.path())
                        .collect();
                    sort_version_dirs_desc(&mut vdirs);
                    for ver_dir in vdirs.into_iter().take(3) {
                        if let Some(uri) = check_gradle_version_dir(&ver_dir, &candidates) {
                            return (make_cached_jar(uri), pom_paths);
                        }
                    }
                }
            }
        }
    }

    // Tier 2: Fast transitive package-prefix probe in Maven repo & Gradle cache
    if let Some(m2) = m2_root.as_ref() {
        let mut probed_prefixes = HashSet::new();
        let mut budget = MAX_M2_SCAN_JARS;
        let mut sources_jars = Vec::new();
        let mut class_jars = Vec::new();

        for cand in &candidates {
            let pkg = cand.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
            let segs: Vec<&str> = pkg.split('/').filter(|s| !s.is_empty()).collect();
            let min_len = segs.len().min(2);
            for len in (min_len..=segs.len().min(3)).rev() {
                let prefix_rel = segs[..len].join("/");
                if !probed_prefixes.insert(prefix_rel.clone()) {
                    continue;
                }
                let prefix_dir = m2.join(&prefix_rel);
                if prefix_dir.is_dir() {
                    collect_m2_jars_under(
                        &prefix_dir,
                        &mut sources_jars,
                        &mut class_jars,
                        &mut budget,
                    );
                }
            }
        }

        for jar in &sources_jars {
            if let Some(entry) = find_candidate_in_sources_jar(jar, &candidates) {
                if let Some(uri) = make_jar_uri(jar, &entry) {
                    return (make_cached_jar(uri), pom_paths);
                }
            }
        }
        for jar in &class_jars {
            if let Some(entry) = find_candidate_in_class_jar(jar, &candidates) {
                if let Some(sources_uri) = check_sibling_sources_jar(jar, &entry) {
                    return (make_cached_jar(sources_uri), pom_paths);
                }
                if let Some(uri) = make_jar_uri(jar, &entry) {
                    return (make_cached_jar(uri), pom_paths);
                }
            }
        }
    }

    if let Some(gradle) = gradle_root.as_ref() {
        let mut group_prefixes = HashSet::new();
        for cand in &candidates {
            let pkg = cand.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
            let segs: Vec<&str> = pkg.split('/').filter(|s| !s.is_empty()).collect();
            if segs.len() >= 2 {
                group_prefixes.insert(format!("{}.{}", segs[0], segs[1]));
            } else if segs.len() == 1 {
                group_prefixes.insert(segs[0].to_string());
            }
        }
        let mut budget = MAX_GRADLE_SCAN_JARS;
        let mut sources_jars = Vec::new();
        let mut class_jars = Vec::new();
        if let Ok(rd) = fs::read_dir(gradle) {
            for entry in rd.flatten() {
                if budget == 0 {
                    break;
                }
                if !entry.file_type().is_ok_and(|t| t.is_dir()) {
                    continue;
                }
                let gname = entry.file_name().to_string_lossy().into_owned();
                let matches_prefix = group_prefixes
                    .iter()
                    .any(|p| gname == *p || gname.starts_with(&format!("{p}.")));
                if matches_prefix {
                    collect_m2_jars_under(
                        &entry.path(),
                        &mut sources_jars,
                        &mut class_jars,
                        &mut budget,
                    );
                }
            }
        }
        for jar in &sources_jars {
            if let Some(entry) = find_candidate_in_sources_jar(jar, &candidates) {
                if let Some(uri) = make_jar_uri(jar, &entry) {
                    return (make_cached_jar(uri), pom_paths);
                }
            }
        }
        for jar in &class_jars {
            if let Some(entry) = find_candidate_in_class_jar(jar, &candidates) {
                if let Some(sources_uri) = check_sibling_sources_jar(jar, &entry) {
                    return (make_cached_jar(sources_uri), pom_paths);
                }
                if let Some(uri) = make_jar_uri(jar, &entry) {
                    return (make_cached_jar(uri), pom_paths);
                }
            }
        }
    }

    // Tier 2b: Workspace local libs/ or target/ jars
    let mut ws_budget = MAX_WORKSPACE_JARS;
    let mut ws_sources = Vec::new();
    let mut ws_classes = Vec::new();
    for dir in collect_manifest_search_dirs(canon_cwd, &query.source_path) {
        for sub in ["libs", "lib", "target"] {
            let sub_dir = dir.join(sub);
            if sub_dir.is_dir() {
                collect_m2_jars_under(&sub_dir, &mut ws_sources, &mut ws_classes, &mut ws_budget);
            }
        }
    }
    for jar in &ws_sources {
        if let Some(entry) = find_candidate_in_sources_jar(jar, &candidates) {
            if let Some(uri) = make_jar_uri(jar, &entry) {
                return (make_cached_jar(uri), pom_paths);
            }
        }
    }
    for jar in &ws_classes {
        if let Some(entry) = find_candidate_in_class_jar(jar, &candidates) {
            if let Some(sources_uri) = check_sibling_sources_jar(jar, &entry) {
                return (make_cached_jar(sources_uri), pom_paths);
            }
            if let Some(uri) = make_jar_uri(jar, &entry) {
                return (make_cached_jar(uri), pom_paths);
            }
        }
    }

    (None, pom_paths)
}

// ---------------------------------------------------------------------------
// Reading & Decompiling jar:<canon_jar_path>!<entry_path>
// ---------------------------------------------------------------------------

fn validate_jar_entry_path(entry_path: &str) -> Result<&str, ProjectFileError> {
    let bad = || ProjectFileError::bad_request(format!("非法 JAR 条目路径: {entry_path}"));
    if entry_path.is_empty()
        || entry_path.starts_with('/')
        || entry_path.contains('\0')
        || entry_path.contains('\\')
        || entry_path.contains('!')
        || entry_path
            .chars()
            .any(|c| matches!(c, '*' | '?' | '[' | ']'))
    {
        return Err(bad());
    }
    for comp in Path::new(entry_path).components() {
        match comp {
            Component::Normal(seg) if !seg.is_empty() => {}
            _ => return Err(bad()),
        }
    }
    let ext = Path::new(entry_path)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);
    match ext.as_deref() {
        Some("java" | "kt" | "kts" | "scala" | "groovy" | "class") => Ok(entry_path),
        _ => Err(bad()),
    }
}

fn allowed_jar_roots(cwd: &Path, env: &EnvContext) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Ok(canon_cwd) = canonicalize_cwd(cwd) {
        roots.push(canon_cwd);
    }
    if let Some(m2) = env.maven_repo_root() {
        if let Ok(c) = fs::canonicalize(&m2) {
            roots.push(c);
        }
    }
    if let Some(gradle) = env.gradle_cache_root() {
        if let Ok(c) = fs::canonicalize(&gradle) {
            roots.push(c);
        }
    }
    if let Some(jdk) = env.jdk_home() {
        if let Ok(c) = fs::canonicalize(&jdk) {
            roots.push(c.clone());
            if let Some(parent) = c.parent() {
                roots.push(parent.to_path_buf());
            }
        }
    }
    roots
}

fn read_jar_entry_with_env(
    cwd: &Path,
    raw: &str,
    env: &EnvContext,
) -> Result<WorkspaceFileContent, ProjectFileError> {
    let rest = raw
        .strip_prefix("jar:")
        .ok_or_else(|| ProjectFileError::bad_request(format!("非法 JAR 路径: {raw}")))?;
    let (jar_path_str, entry_path) = rest
        .split_once('!')
        .ok_or_else(|| ProjectFileError::bad_request(format!("缺少 JAR 条目分隔符: {raw}")))?;

    if jar_path_str.is_empty() || jar_path_str.contains('\0') {
        return Err(ProjectFileError::bad_request(format!("非法 JAR 路径: {raw}")));
    }
    let entry_path = validate_jar_entry_path(entry_path)?;

    let jar_path = Path::new(jar_path_str);
    if !jar_path.is_absolute() {
        return Err(ProjectFileError::bad_request(format!(
            "JAR 路径必须为绝对路径: {jar_path_str}"
        )));
    }
    if jar_path
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(ProjectFileError::bad_request(format!(
            "JAR 路径不允许上级目录跳转: {jar_path_str}"
        )));
    }

    let canon_jar = fs::canonicalize(jar_path).map_err(|err| {
        ProjectFileError::bad_request(format!("无法访问 JAR 文件 {jar_path_str}: {err}"))
    })?;
    let jar_meta = fs::metadata(&canon_jar)
        .map_err(|err| ProjectFileError::io(format!("读取 JAR 元数据失败: {err}")))?;
    if !jar_meta.is_file() {
        return Err(ProjectFileError::bad_request(format!(
            "目标不是有效 JAR 文件: {jar_path_str}"
        )));
    }
    let jar_ext = canon_jar
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);
    if !matches!(jar_ext.as_deref(), Some("jar" | "zip")) {
        return Err(ProjectFileError::bad_request(format!(
            "仅支持读取 .jar 或 .zip 归档: {jar_path_str}"
        )));
    }

    let allowed = allowed_jar_roots(cwd, env);
    if !allowed.iter().any(|root| canon_jar.starts_with(root)) {
        return Err(ProjectFileError::bad_request(
            "JAR 文件不在允许的工作区或本地依赖仓库目录内",
        ));
    }

    if !zip_has_entry(&canon_jar, entry_path) {
        return Err(ProjectFileError::bad_request(format!(
            "JAR 中不存在条目: {entry_path}"
        )));
    }

    let jar_posix = to_posix_rel(&canon_jar);
    let jar_filename = canon_jar
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "archive.jar".to_string());
    let display_path = format!("jar:{jar_posix}!{entry_path}");
    let entry_name = entry_path.rsplit('/').next().unwrap_or(entry_path).to_string();
    let entry_ext = Path::new(entry_path)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);

    if entry_ext.as_deref() == Some("class") {
        let mtime = jar_meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let cache_key = DecompileCacheKey {
            jar_path: jar_posix,
            entry_path: entry_path.to_string(),
            jar_stamp: format!("{mtime}:{}", jar_meta.len()),
        };

        let cached = decompile_cache()
            .lock()
            .ok()
            .and_then(|mut c| c.get(&cache_key));

        let (text, truncated) = if let Some(hit) = cached {
            hit
        } else {
            let raw_text = decompile_class_entry(&canon_jar, &jar_filename, entry_path, env)?;
            let (text, truncated) = truncate_utf8_text(raw_text, MAX_TEXT_BYTES);
            if let Ok(mut c) = decompile_cache().lock() {
                c.insert(cache_key, text.clone(), truncated);
            }
            (text, truncated)
        };

        let size = text.len() as u64;
        return Ok(WorkspaceFileContent {
            path: display_path,
            name: entry_name,
            size,
            is_binary: false,
            is_image: false,
            truncated,
            content: Some(text),
            media_type: None,
            image_data: None,
            language: Some("java".to_string()),
            stamp: Some("virtual".to_string()),
            media_url: None,
            preview_url: None,
            abs_path: None,
            origin_label: Some(jar_filename),
            is_decompiled: Some(true),
        });
    }

    let bytes = unzip_entry(&canon_jar, entry_path)?;
    if bytes.is_empty() {
        return Err(ProjectFileError::io(format!(
            "无法从 JAR 中提取条目: {entry_path}"
        )));
    }
    let truncated = bytes.len() > MAX_TEXT_BYTES;
    let slice = if truncated {
        truncate_utf8_bytes(&bytes[..MAX_TEXT_BYTES])
    } else {
        bytes.as_slice()
    };
    let content = String::from_utf8_lossy(slice).into_owned();
    let size = content.len() as u64;
    let language = match entry_ext.as_deref() {
        Some("scala") => Some("scala".to_string()),
        Some("groovy") => Some("groovy".to_string()),
        _ => infer_language(&entry_name, entry_ext.as_deref()).map(String::from),
    };

    Ok(WorkspaceFileContent {
        path: display_path,
        name: entry_name,
        size,
        is_binary: false,
        is_image: false,
        truncated,
        content: Some(content),
        media_type: None,
        image_data: None,
        language,
        stamp: Some("virtual".to_string()),
        media_url: None,
        preview_url: None,
        abs_path: None,
        origin_label: Some(jar_filename),
        is_decompiled: Some(false),
    })
}

fn truncate_utf8_bytes(bytes: &[u8]) -> &[u8] {
    match std::str::from_utf8(bytes) {
        Ok(_) => bytes,
        Err(err) => &bytes[..err.valid_up_to()],
    }
}

fn truncate_utf8_text(mut text: String, max_bytes: usize) -> (String, bool) {
    if text.len() <= max_bytes {
        return (text, false);
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    text.truncate(end);
    (text, true)
}

fn run_command_with_timeout(
    mut cmd: Command,
    timeout: Duration,
    max_stdout: usize,
) -> Option<Vec<u8>> {
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;

    let stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let mut limited = stdout.take(max_stdout as u64 + 1);
        let _ = limited.read_to_end(&mut buf);
        buf
    });

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };

    let bytes = reader.join().ok()?;
    let status = status?;
    status.success().then_some(bytes)
}

struct TempDirGuard(PathBuf);

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn make_unique_temp_dir(prefix: &str) -> Result<TempDirGuard, ProjectFileError> {
    static COUNTER: AtomicU64 = AtomicU64::new(1);
    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("{prefix}-{}-{seq}-{nanos}", std::process::id()));
    fs::create_dir_all(&dir)
        .map_err(|err| ProjectFileError::io(format!("创建临时目录失败: {err}")))?;
    Ok(TempDirGuard(dir))
}

struct IdeaDecompiler {
    jar: PathBuf,
    jbr_java: Option<PathBuf>,
}

fn jbr_java_for_decompiler_jar(jar_path: &Path) -> Option<PathBuf> {
    let contents_dir = jar_path.ancestors().nth(4)?;
    let jbr_java = contents_dir.join("jbr/Contents/Home/bin/java");
    jbr_java.is_file().then_some(jbr_java)
}

fn discover_idea_decompiler() -> Option<&'static IdeaDecompiler> {
    static DECOMPILER: OnceLock<Option<IdeaDecompiler>> = OnceLock::new();
    DECOMPILER
        .get_or_init(|| {
            if !cfg!(target_os = "macos") {
                return None;
            }
            let home = project_files::home_dir_from_env().or_else(dirs::home_dir);
            let mut app_dirs = vec![PathBuf::from("/Applications")];
            if let Some(ref h) = home {
                app_dirs.push(h.join("Applications"));
            }
            for apps in app_dirs {
                if let Ok(rd) = fs::read_dir(&apps) {
                    for entry in rd.flatten() {
                        let name = entry.file_name().to_string_lossy().into_owned();
                        if name.starts_with("IntelliJ IDEA") && name.ends_with(".app") {
                            let jar = entry
                                .path()
                                .join("Contents/plugins/java-decompiler/lib/java-decompiler.jar");
                            if jar.is_file() {
                                let jbr_java = jbr_java_for_decompiler_jar(&jar);
                                return Some(IdeaDecompiler { jar, jbr_java });
                            }
                        }
                    }
                }
            }
            if let Some(ref h) = home {
                let toolbox = h.join("Library/Application Support/JetBrains/Toolbox/apps");
                if let Some(jar) = scan_for_decompiler_jar(&toolbox, 5) {
                    let jbr_java = jbr_java_for_decompiler_jar(&jar);
                    return Some(IdeaDecompiler { jar, jbr_java });
                }
            }
            None
        })
        .as_ref()
}

fn scan_for_decompiler_jar(dir: &Path, depth: usize) -> Option<PathBuf> {
    if depth == 0 || !dir.is_dir() {
        return None;
    }
    let direct = dir.join("Contents/plugins/java-decompiler/lib/java-decompiler.jar");
    if direct.is_file() {
        return Some(direct);
    }
    let Ok(rd) = fs::read_dir(dir) else {
        return None;
    };
    for entry in rd.flatten().take(64) {
        if !entry.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        let path = entry.path();
        if let Some(found) = scan_for_decompiler_jar(&path, depth - 1) {
            return Some(found);
        }
    }
    None
}

fn find_jdk_tool(tool_name: &str, env: &EnvContext) -> Option<PathBuf> {
    if let Some(jdk) = env.jdk_home() {
        let bin = jdk.join("bin").join(tool_name);
        if bin.is_file() {
            return Some(bin);
        }
    }
    let fallback = Path::new("/usr/bin").join(tool_name);
    fallback.is_file().then_some(fallback)
}

fn extract_zip_entry_capped(jar: &Path, entry: &str, max_bytes: usize) -> Option<Vec<u8>> {
    let mut cmd = Command::new("/usr/bin/unzip");
    cmd.env_remove("UNZIP")
        .env_remove("UNZIPOPT")
        .arg("-p")
        .arg(jar)
        .arg(entry);
    let bytes = run_command_with_timeout(cmd, Duration::from_secs(4), max_bytes)?;
    (!bytes.is_empty() && bytes.len() <= max_bytes).then_some(bytes)
}

fn decompile_with_fernflower(
    canon_jar: &Path,
    jar_filename: &str,
    entry_path: &str,
    dotted_fqn: &str,
    env: &EnvContext,
) -> Option<String> {
    let decompiler = discover_idea_decompiler()?;
    let java_bin = decompiler
        .jbr_java
        .as_deref()
        .filter(|p| p.is_file())
        .map(Path::to_path_buf)
        .or_else(|| find_jdk_tool("java", env))?;
    let stem = entry_path.strip_suffix(".class")?;
    let inner_prefix = format!("{stem}$");
    let simple_name = stem.rsplit('/').next().unwrap_or(stem);

    let tmp = make_unique_temp_dir("helm-decompile").ok()?;
    let in_dir = tmp.0.join("in");
    let out_dir = tmp.0.join("out");
    fs::create_dir_all(&in_dir).ok()?;
    fs::create_dir_all(&out_dir).ok()?;

    let mut entries = vec![entry_path.to_string()];
    let inner = zip_matching_entries(
        canon_jar,
        |name| {
            name.starts_with(&inner_prefix)
                && name.ends_with(".class")
                && !name.contains("..")
                && !name.starts_with('/')
                && !name.chars().any(|c| matches!(c, '*' | '?' | '[' | ']'))
        },
        MAX_INNER_CLASSES,
    );
    entries.extend(inner);

    let mut extracted_files = Vec::new();
    for entry in &entries {
        let Some(bytes) = extract_zip_entry_capped(canon_jar, entry, MAX_CLASS_BYTES) else {
            continue;
        };
        let fname = entry.rsplit('/').next().unwrap_or(entry);
        let dest = in_dir.join(fname);
        if fs::write(&dest, &bytes).is_ok() {
            extracted_files.push(dest);
        }
    }
    if extracted_files.is_empty() {
        return None;
    }

    let mut cmd = Command::new(java_bin);
    cmd.arg("-cp")
        .arg(&decompiler.jar)
        .arg("org.jetbrains.java.decompiler.main.decompiler.ConsoleDecompiler")
        .arg("-dgs=1")
        .arg("-rsy=1");
    for f in &extracted_files {
        cmd.arg(f);
    }
    cmd.arg(&out_dir);

    run_command_with_timeout(cmd, DECOMPILER_TIMEOUT, 64 * 1024)?;
    let out_java = [
        out_dir.join(format!("{simple_name}.java")),
        out_dir.join(format!("{stem}.java")),
    ]
    .into_iter()
    .find(|p| p.is_file())?;
    let body = fs::read_to_string(&out_java).ok()?;
    if body.trim().is_empty() {
        return None;
    }
    Some(format!(
        "// Decompiled from {jar_filename} ({dotted_fqn}.class)\n{body}"
    ))
}

fn decompile_with_javap(
    canon_jar: &Path,
    jar_filename: &str,
    dotted_fqn: &str,
    env: &EnvContext,
) -> Option<String> {
    let javap_bin = find_jdk_tool("javap", env)?;
    let mut cmd = Command::new(javap_bin);
    cmd.arg("-p")
        .arg("-constants")
        .arg("-cp")
        .arg(canon_jar)
        .arg(dotted_fqn);
    let bytes = run_command_with_timeout(cmd, JAVAP_TIMEOUT, MAX_TEXT_BYTES)?;
    let body = String::from_utf8_lossy(&bytes);
    if body.trim().is_empty() {
        return None;
    }
    Some(format!(
        "// Class outline from {jar_filename} (javap -p -constants; no -sources.jar found)\n{body}"
    ))
}

fn decompile_class_entry(
    canon_jar: &Path,
    jar_filename: &str,
    entry_path: &str,
    env: &EnvContext,
) -> Result<String, ProjectFileError> {
    let stem = entry_path
        .strip_suffix(".class")
        .ok_or_else(|| ProjectFileError::bad_request("无效 .class 条目"))?;
    let dotted_fqn = stem.replace('/', ".");

    if let Some(decompiled) =
        decompile_with_fernflower(canon_jar, jar_filename, entry_path, &dotted_fqn, env)
    {
        return Ok(decompiled);
    }
    if let Some(outline) = decompile_with_javap(canon_jar, jar_filename, &dotted_fqn, env) {
        return Ok(outline);
    }
    Err(ProjectFileError::io(
        "无法反编译该 class 文件（未检测到可用的本机 JDK / javap）",
    ))
}

// ---------------------------------------------------------------------------
// C. Rust External Dependency Resolution
// ---------------------------------------------------------------------------

fn is_valid_rust_ident(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn normalize_crate_name(name: &str) -> String {
    name.replace('-', "_")
}

#[derive(Debug, Clone)]
struct CargoLockPackage {
    name: String,
    version: String,
    source: Option<String>,
}

fn parse_cargo_lock(path: &Path) -> Vec<CargoLockPackage> {
    let Ok(text) = fs::read_to_string(path) else {
        return Vec::new();
    };
    let Ok(val) = text.parse::<toml::Value>() else {
        return Vec::new();
    };
    let Some(pkgs) = val.get("package").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for pkg in pkgs {
        let Some(name) = pkg.get("name").and_then(|v| v.as_str()) else {
            continue;
        };
        let Some(version) = pkg.get("version").and_then(|v| v.as_str()) else {
            continue;
        };
        let source = pkg.get("source").and_then(|v| v.as_str()).map(String::from);
        out.push(CargoLockPackage {
            name: name.to_string(),
            version: version.to_string(),
            source,
        });
    }
    out
}

fn inspect_cargo_toml_dep(
    cargo_toml_path: &Path,
    crate_alias: &str,
) -> (Option<String>, Option<PathBuf>) {
    let Ok(text) = fs::read_to_string(cargo_toml_path) else {
        return (None, None);
    };
    let Ok(val) = text.parse::<toml::Value>() else {
        return (None, None);
    };
    let norm_alias = normalize_crate_name(crate_alias);

    let mut tables: Vec<&toml::value::Table> = Vec::new();
    for key in ["dependencies", "dev-dependencies", "build-dependencies"] {
        if let Some(t) = val.get(key).and_then(|v| v.as_table()) {
            tables.push(t);
        }
    }
    if let Some(ws) = val.get("workspace").and_then(|v| v.as_table()) {
        if let Some(t) = ws.get("dependencies").and_then(|v| v.as_table()) {
            tables.push(t);
        }
    }

    for table in tables {
        for (dep_key, spec) in table {
            if normalize_crate_name(dep_key) != norm_alias {
                continue;
            }
            if let Some(spec_table) = spec.as_table() {
                let renamed = spec_table
                    .get("package")
                    .and_then(|v| v.as_str())
                    .map(String::from);
                let path_dep = spec_table
                    .get("path")
                    .and_then(|v| v.as_str())
                    .and_then(|rel| cargo_toml_path.parent().map(|d| d.join(rel)));
                return (renamed, path_dep);
            }
        }
    }
    (None, None)
}

fn resolve_rust_stdlib_src(crate_name: &str, env: &EnvContext) -> Option<PathBuf> {
    if let Some(custom) = env.rust_src_path.as_ref() {
        for candidate in [
            custom.join(crate_name).join("src"),
            custom.join("library").join(crate_name).join("src"),
            custom.to_path_buf(),
        ] {
            if candidate.join("lib.rs").is_file() {
                return Some(candidate);
            }
        }
    }
    let sysroot = cached_rustc_sysroot()?;
    let src = sysroot
        .join("lib/rustlib/src/rust/library")
        .join(crate_name)
        .join("src");
    src.is_dir().then_some(src)
}

fn resolve_rust_module_file(
    src_dir: &Path,
    module_segments: &[&str],
    explicit_symbol: Option<&str>,
) -> Option<(PathBuf, Option<String>)> {
    if !src_dir.is_dir() {
        return None;
    }

    let mut matched_file: Option<PathBuf> = None;
    let mut inferred_symbol: Option<&str> = explicit_symbol;

    for len in (1..=module_segments.len()).rev() {
        let prefix = &module_segments[..len];
        let mut rel_mod = PathBuf::new();
        for seg in prefix {
            rel_mod.push(seg);
        }
        let direct_rs = src_dir.join(&rel_mod).with_extension("rs");
        let mod_rs = src_dir.join(&rel_mod).join("mod.rs");
        if direct_rs.is_file() {
            matched_file = Some(direct_rs);
            if inferred_symbol.is_none() && len < module_segments.len() {
                inferred_symbol = Some(module_segments[len]);
            }
            break;
        }
        if mod_rs.is_file() {
            matched_file = Some(mod_rs);
            if inferred_symbol.is_none() && len < module_segments.len() {
                inferred_symbol = Some(module_segments[len]);
            }
            break;
        }
    }

    if matched_file.is_none() {
        if inferred_symbol.is_none() {
            inferred_symbol = module_segments.last().copied();
        }
        for root_file in ["lib.rs", "main.rs"] {
            let candidate = src_dir.join(root_file);
            if candidate.is_file() {
                matched_file = Some(candidate);
                break;
            }
        }
    }

    let mut file = matched_file?;

    // If we landed on lib.rs/mod.rs and have a symbol not declared there, try following a `pub use submod::...Symbol` one hop.
    if let Some(sym) = inferred_symbol {
        if let Ok(text) = fs::read_to_string(&file) {
            if find_symbol_line(&ExternalDependencyEcosystem::Rust, &text, sym).is_none() {
                if let Some(reexport_mod) = find_rust_reexport_module(&text, sym) {
                    if let Some(parent) = file.parent() {
                        let sub_rs = parent.join(format!("{reexport_mod}.rs"));
                        let sub_mod = parent.join(&reexport_mod).join("mod.rs");
                        let next_file = if sub_rs.is_file() {
                            Some(sub_rs)
                        } else if sub_mod.is_file() {
                            Some(sub_mod)
                        } else {
                            None
                        };
                        if let Some(nf) = next_file {
                            file = nf;
                        }
                    }
                }
            }
        }
    }

    Some((file, inferred_symbol.map(String::from)))
}

fn find_rust_reexport_module(src: &str, symbol: &str) -> Option<String> {
    for line in src.lines() {
        let trimmed = line.trim();
        let Some(rest) = trimmed
            .strip_prefix("pub use ")
            .or_else(|| trimmed.strip_prefix("pub(crate) use "))
        else {
            continue;
        };
        if !contains_whole_ident(rest, symbol) {
            continue;
        }
        let cleaned = rest
            .trim_start_matches("self::")
            .trim_start_matches("crate::");
        if let Some((first, _)) = cleaned.split_once("::") {
            if is_valid_rust_ident(first) {
                return Some(first.to_string());
            }
        }
    }
    None
}

fn find_cargo_registry_crate_src(
    cargo_home: &Path,
    pkg_name: &str,
    version: Option<&str>,
) -> Option<(PathBuf, String)> {
    let registry_src = cargo_home.join("registry/src");
    if !registry_src.is_dir() {
        return None;
    }
    let norm_target = normalize_crate_name(pkg_name);
    let mut fallback_candidates: Vec<(String, PathBuf)> = Vec::new();

    if let Ok(indexes) = fs::read_dir(&registry_src) {
        for idx_entry in indexes.flatten() {
            if !idx_entry.file_type().is_ok_and(|t| t.is_dir()) {
                continue;
            }
            let idx_path = idx_entry.path();
            if let Some(ver) = version {
                for variant in [pkg_name.to_string(), pkg_name.replace('_', "-"), pkg_name.replace('-', "_")] {
                    let dir = idx_path.join(format!("{variant}-{ver}")).join("src");
                    if dir.is_dir() {
                        return Some((dir, format!("{variant} {ver}")));
                    }
                }
            }
            if let Ok(crates) = fs::read_dir(&idx_path) {
                for entry in crates.flatten() {
                    if !entry.file_type().is_ok_and(|t| t.is_dir()) {
                        continue;
                    }
                    let dir_name = entry.file_name().to_string_lossy().into_owned();
                    let Some((name_part, ver_part)) = split_crate_dir_name(&dir_name) else {
                        continue;
                    };
                    if normalize_crate_name(name_part) == norm_target {
                        let src = entry.path().join("src");
                        if src.is_dir() {
                            fallback_candidates.push((ver_part.to_string(), src));
                        }
                    }
                }
            }
        }
    }

    fallback_candidates.sort_by(|a, b| version_sort_key(&b.0).cmp(&version_sort_key(&a.0)));
    fallback_candidates
        .into_iter()
        .next()
        .map(|(ver, src)| (src, format!("{pkg_name} {ver}")))
}

fn split_crate_dir_name(dir_name: &str) -> Option<(&str, &str)> {
    // Split on the last '-' where the following part starts with a digit (e.g. "serde_json-1.0.154").
    for (idx, _) in dir_name.rmatch_indices('-') {
        let rest = &dir_name[idx + 1..];
        if rest.bytes().next().is_some_and(|b| b.is_ascii_digit()) {
            return Some((&dir_name[..idx], rest));
        }
    }
    None
}

fn find_cargo_git_crate_src(cargo_home: &Path, pkg_name: &str) -> Option<(PathBuf, String)> {
    let checkouts = cargo_home.join("git/checkouts");
    if !checkouts.is_dir() {
        return None;
    }
    let norm_target = normalize_crate_name(pkg_name);
    let Ok(rd) = fs::read_dir(&checkouts) else {
        return None;
    };
    for repo in rd.flatten() {
        if !repo.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        let rname = repo.file_name().to_string_lossy().into_owned();
        let matches_name = rname
            .rsplit_once('-')
            .is_some_and(|(base, _)| normalize_crate_name(base) == norm_target)
            || normalize_crate_name(&rname) == norm_target;
        if !matches_name {
            continue;
        }
        if let Ok(revs) = fs::read_dir(repo.path()) {
            for rev in revs.flatten() {
                let src = rev.path().join("src");
                if src.is_dir() {
                    return Some((src, format!("{pkg_name} (git)")));
                }
            }
        }
    }
    None
}

fn resolve_rust_target(
    canon_cwd: &Path,
    query: &ExternalDependencyQuery,
    env: &EnvContext,
) -> Option<CachedTarget> {
    let raw = query.specifier.trim().trim_start_matches("::");
    let segs: Vec<&str> = raw.split("::").filter(|s| !s.is_empty()).collect();
    if segs.is_empty() || !segs.iter().all(|s| is_valid_rust_ident(s)) {
        return None;
    }
    let crate_alias = segs[0];
    let module_segs = &segs[1..];
    let explicit_symbol = query
        .symbol
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if matches!(crate_alias, "std" | "core" | "alloc") {
        let src_dir = resolve_rust_stdlib_src(crate_alias, env)?;
        let (file, symbol) = resolve_rust_module_file(&src_dir, module_segs, explicit_symbol)?;
        let canon = fs::canonicalize(file).ok()?;
        return Some(CachedTarget::File {
            canon_path: canon,
            origin_label: Some(format!("Rust {crate_alias}")),
            symbol,
        });
    }

    let search_dirs = collect_manifest_search_dirs(canon_cwd, &query.source_path);
    let mut real_pkg_name = crate_alias.to_string();
    let mut path_dep_dir: Option<PathBuf> = None;
    let mut lock_pkg: Option<CargoLockPackage> = None;

    for dir in &search_dirs {
        let toml_path = dir.join("Cargo.toml");
        if toml_path.is_file() {
            let (renamed, pdep) = inspect_cargo_toml_dep(&toml_path, crate_alias);
            if let Some(name) = renamed {
                real_pkg_name = name;
            }
            if pdep.is_some() && path_dep_dir.is_none() {
                path_dep_dir = pdep;
            }
        }
    }

    if let Some(pdep) = path_dep_dir {
        let src = pdep.join("src");
        if src.is_dir() {
            if let Some((file, symbol)) =
                resolve_rust_module_file(&src, module_segs, explicit_symbol)
            {
                if let Ok(canon) = fs::canonicalize(file) {
                    return Some(CachedTarget::File {
                        canon_path: canon,
                        origin_label: Some(real_pkg_name),
                        symbol,
                    });
                }
            }
        }
    }

    let norm_target = normalize_crate_name(&real_pkg_name);
    for dir in &search_dirs {
        let lock_path = dir.join("Cargo.lock");
        if lock_path.is_file() {
            let pkgs = parse_cargo_lock(&lock_path);
            if let Some(found) = pkgs
                .into_iter()
                .find(|p| normalize_crate_name(&p.name) == norm_target)
            {
                lock_pkg = Some(found);
                break;
            }
        }
    }

    let cargo_home = env.cargo_home()?;
    let lookup_name = lock_pkg
        .as_ref()
        .map(|p| p.name.as_str())
        .unwrap_or(&real_pkg_name);
    let lookup_version = lock_pkg.as_ref().map(|p| p.version.as_str());

    let is_git_source = lock_pkg
        .as_ref()
        .and_then(|p| p.source.as_deref())
        .is_some_and(|s| s.starts_with("git+"));

    let (src_dir, origin) = if is_git_source {
        find_cargo_git_crate_src(&cargo_home, lookup_name)
            .or_else(|| find_cargo_registry_crate_src(&cargo_home, lookup_name, lookup_version))?
    } else {
        find_cargo_registry_crate_src(&cargo_home, lookup_name, lookup_version)
            .or_else(|| find_cargo_git_crate_src(&cargo_home, lookup_name))?
    };
    let (file, symbol) = resolve_rust_module_file(&src_dir, module_segs, explicit_symbol)?;
    let canon = fs::canonicalize(file).ok()?;
    Some(CachedTarget::File {
        canon_path: canon,
        origin_label: Some(origin),
        symbol,
    })
}

// ---------------------------------------------------------------------------
// D. Python External Dependency Resolution (Pure Filesystem, Zero Execution)
// ---------------------------------------------------------------------------

fn is_valid_python_ident(s: &str) -> bool {
    let mut chars = s.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

#[derive(Debug, Clone)]
struct PythonRoot {
    dir: PathBuf,
    is_stdlib: bool,
}

fn find_venv_site_packages(venv_dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let lib_dir = venv_dir.join("lib");
    if let Ok(rd) = fs::read_dir(&lib_dir) {
        let mut py_dirs: Vec<PathBuf> = rd
            .flatten()
            .filter(|e| {
                e.file_type().is_ok_and(|t| t.is_dir())
                    && e.file_name().to_string_lossy().starts_with("python")
            })
            .map(|e| e.path())
            .collect();
        sort_version_dirs_desc(&mut py_dirs);
        for py in py_dirs {
            let sp = py.join("site-packages");
            if sp.is_dir() {
                out.push(sp);
            }
        }
    }
    let direct_sp = lib_dir.join("site-packages");
    if direct_sp.is_dir() {
        out.push(direct_sp);
    }
    out
}

fn parse_pth_editable_dirs(site_packages: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let Ok(rd) = fs::read_dir(site_packages) else {
        return out;
    };
    let mut checked = 0usize;
    for entry in rd.flatten() {
        if checked >= MAX_PTH_FILES {
            break;
        }
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("pth") {
            continue;
        }
        checked += 1;
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_file() || meta.len() > MAX_PTH_BYTES {
            continue;
        }
        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        for line in text.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty()
                || trimmed.starts_with('#')
                || trimmed.starts_with("import ")
                || trimmed.starts_with("import\t")
            {
                continue;
            }
            if trimmed.starts_with('/') {
                let target = PathBuf::from(trimmed);
                if target.is_dir() {
                    out.push(target);
                }
            }
        }
    }
    out
}

fn find_stdlib_from_pyvenv_cfg(venv_dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let cfg = venv_dir.join("pyvenv.cfg");
    let Ok(text) = fs::read_to_string(&cfg) else {
        return out;
    };
    let mut home_bin: Option<PathBuf> = None;
    let mut version_prefix: Option<String> = None;
    for line in text.lines() {
        if let Some((k, v)) = line.split_once('=') {
            let key = k.trim();
            let val = v.trim();
            if key == "home" && !val.is_empty() {
                home_bin = Some(PathBuf::from(val));
            } else if key == "version" {
                let parts: Vec<&str> = val.split('.').collect();
                if parts.len() >= 2 {
                    version_prefix = Some(format!("python{}.{}", parts[0], parts[1]));
                }
            }
        }
    }
    if let Some(bin_dir) = home_bin {
        if let Some(prefix_dir) = bin_dir.parent() {
            let lib = prefix_dir.join("lib");
            if let Some(ref py_ver) = version_prefix {
                let exact = lib.join(py_ver);
                if exact.is_dir() {
                    out.push(exact);
                }
            }
            if let Ok(rd) = fs::read_dir(&lib) {
                let mut py_dirs: Vec<PathBuf> = rd
                    .flatten()
                    .filter(|e| {
                        e.file_type().is_ok_and(|t| t.is_dir())
                            && e.file_name().to_string_lossy().starts_with("python")
                    })
                    .map(|e| e.path())
                    .collect();
                sort_version_dirs_desc(&mut py_dirs);
                out.extend(py_dirs);
            }
        }
    }
    out
}

fn collect_python_roots(canon_cwd: &Path, source_path: &str, env: &EnvContext) -> Vec<PythonRoot> {
    let mut roots: Vec<PythonRoot> = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();
    let mut push_root = |dir: PathBuf, is_stdlib: bool| {
        if let Ok(canon) = fs::canonicalize(&dir) {
            if canon.is_dir() && seen.insert(canon.clone()) {
                roots.push(PythonRoot {
                    dir: canon,
                    is_stdlib,
                });
            }
        }
    };

    let mut discovered_venvs: Vec<PathBuf> = Vec::new();
    for dir in collect_manifest_search_dirs(canon_cwd, source_path) {
        for venv_name in [".venv", "venv", ".env", "env"] {
            let venv = dir.join(venv_name);
            if venv.is_dir() {
                let sps = find_venv_site_packages(&venv);
                if !sps.is_empty() {
                    discovered_venvs.push(venv);
                    for sp in sps {
                        let editable = parse_pth_editable_dirs(&sp);
                        push_root(sp, false);
                        for ed in editable {
                            push_root(ed, false);
                        }
                    }
                }
            }
        }
    }

    for env_venv in [env.virtual_env.as_ref(), env.conda_prefix.as_ref()]
        .into_iter()
        .flatten()
    {
        if env_venv.is_dir() {
            discovered_venvs.push(env_venv.clone());
            for sp in find_venv_site_packages(env_venv) {
                let editable = parse_pth_editable_dirs(&sp);
                push_root(sp, false);
                for ed in editable {
                    push_root(ed, false);
                }
            }
        }
    }

    for pp in &env.python_path {
        if pp.is_dir() {
            push_root(pp.clone(), false);
        }
    }

    // Stdlib discovery
    if let Some(stdlib) = env.python_stdlib.as_ref() {
        if stdlib.is_dir() {
            push_root(stdlib.clone(), true);
        }
    }
    for venv in &discovered_venvs {
        for stdlib in find_stdlib_from_pyvenv_cfg(venv) {
            push_root(stdlib, true);
        }
    }
    for framework_base in [
        "/opt/homebrew/Frameworks/Python.framework/Versions",
        "/Library/Frameworks/Python.framework/Versions",
    ] {
        let base = Path::new(framework_base);
        if let Ok(rd) = fs::read_dir(base) {
            let mut versions: Vec<PathBuf> = rd
                .flatten()
                .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
                .map(|e| e.path())
                .collect();
            sort_version_dirs_desc(&mut versions);
            for v in versions {
                let lib = v.join("lib");
                if let Ok(lrd) = fs::read_dir(&lib) {
                    for e in lrd.flatten() {
                        if e.file_type().is_ok_and(|t| t.is_dir())
                            && e.file_name().to_string_lossy().starts_with("python")
                        {
                            push_root(e.path(), true);
                        }
                    }
                }
            }
        }
    }
    if let Ok(rd) = fs::read_dir("/usr/lib") {
        let mut py_dirs: Vec<PathBuf> = rd
            .flatten()
            .filter(|e| {
                e.file_type().is_ok_and(|t| t.is_dir())
                    && e.file_name().to_string_lossy().starts_with("python")
            })
            .map(|e| e.path())
            .collect();
        sort_version_dirs_desc(&mut py_dirs);
        for d in py_dirs {
            push_root(d, true);
        }
    }

    roots
}

fn probe_python_module_in_root(root: &Path, segs: &[&str]) -> Option<PathBuf> {
    if segs.is_empty() {
        return None;
    }
    let mut rel = PathBuf::new();
    for s in segs {
        rel.push(s);
    }
    let candidates = [
        root.join(&rel).with_extension("py"),
        root.join(&rel).join("__init__.py"),
        root.join(&rel).with_extension("pyi"),
        root.join(&rel).join("__init__.pyi"),
    ];
    for c in candidates {
        if c.is_file() {
            return Some(c);
        }
    }
    // PEP 561 stub package: <pkg>-stubs/...
    let mut stub_rel = PathBuf::from(format!("{}-stubs", segs[0]));
    for s in &segs[1..] {
        stub_rel.push(s);
    }
    for c in [
        root.join(&stub_rel).with_extension("pyi"),
        root.join(&stub_rel).join("__init__.pyi"),
    ] {
        if c.is_file() {
            return Some(c);
        }
    }
    None
}

fn resolve_python_target(
    canon_cwd: &Path,
    query: &ExternalDependencyQuery,
    env: &EnvContext,
) -> Option<CachedTarget> {
    let raw = query.specifier.trim();
    let segs: Vec<&str> = raw.split('.').collect();
    if segs.is_empty() || !segs.iter().all(|s| is_valid_python_ident(s)) {
        return None;
    }

    let roots = collect_python_roots(canon_cwd, &query.source_path, env);
    let explicit_symbol = query
        .symbol
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    for root in &roots {
        for len in (1..=segs.len()).rev() {
            if let Some(found) = probe_python_module_in_root(&root.dir, &segs[..len]) {
                let Ok(canon) = fs::canonicalize(&found) else {
                    continue;
                };
                if is_sensitive_external_path(&canon) {
                    continue;
                }
                let effective_sym = explicit_symbol.or_else(|| segs.get(len).copied());
                let origin_label = if root.is_stdlib {
                    Some("Python stdlib".to_string())
                } else {
                    Some(format!("site-packages · {}", segs[0]))
                };
                return Some(CachedTarget::File {
                    canon_path: canon,
                    origin_label,
                    symbol: effective_sym.map(String::from),
                });
            }
        }
    }
    None
}

// ---------------------------------------------------------------------------
// E. Node / TypeScript External Dependency Resolution
// ---------------------------------------------------------------------------

fn parse_node_specifier(specifier: &str) -> Option<(String, Option<String>)> {
    let raw = specifier.trim();
    if raw.is_empty()
        || raw.starts_with('.')
        || raw.starts_with('/')
        || raw.contains('\\')
        || raw.contains('\0')
    {
        return None;
    }
    let parts: Vec<&str> = raw.split('/').collect();
    if parts.iter().any(|p| p.is_empty() || *p == "." || *p == "..") {
        return None;
    }
    if raw.starts_with('@') {
        if parts.len() < 2 {
            return None;
        }
        let pkg = format!("{}/{}", parts[0], parts[1]);
        let sub = (parts.len() > 2).then(|| parts[2..].join("/"));
        Some((pkg, sub))
    } else {
        let pkg = parts[0].to_string();
        let sub = (parts.len() > 1).then(|| parts[1..].join("/"));
        Some((pkg, sub))
    }
}

fn types_pkg_name(pkg: &str) -> String {
    if let Some(rest) = pkg.strip_prefix('@') {
        rest.replace('/', "__")
    } else {
        pkg.to_string()
    }
}

fn resolve_exports_value(val: &serde_json::Value, depth: usize) -> Option<String> {
    if depth > 8 {
        return None;
    }
    match val {
        serde_json::Value::String(s) => Some(s.clone()),
        serde_json::Value::Array(arr) => arr
            .iter()
            .find_map(|item| resolve_exports_value(item, depth + 1)),
        serde_json::Value::Object(map) => {
            for key in ["types", "typings", "import", "default", "require", "node", "browser"] {
                if let Some(v) = map.get(key) {
                    if let Some(resolved) = resolve_exports_value(v, depth + 1) {
                        return Some(resolved);
                    }
                }
            }
            None
        }
        _ => None,
    }
}

fn lookup_exports_target(exports: &serde_json::Value, subpath: Option<&str>) -> Option<String> {
    match subpath {
        None => {
            if let serde_json::Value::Object(map) = exports {
                if let Some(dot) = map.get(".") {
                    return resolve_exports_value(dot, 0);
                }
                // Conditional export object directly at root (keys don't start with '.')
                if !map.keys().any(|k| k.starts_with('.')) {
                    return resolve_exports_value(exports, 0);
                }
                None
            } else {
                resolve_exports_value(exports, 0)
            }
        }
        Some(sub) => {
            let serde_json::Value::Object(map) = exports else {
                return None;
            };
            let key = format!("./{sub}");
            if let Some(val) = map.get(&key) {
                if let Some(target) = resolve_exports_value(val, 0) {
                    return Some(target);
                }
            }
            // Simple wildcard export pattern e.g. "./*": "./dist/*.d.ts"
            for (pat, val) in map {
                if let Some((prefix, suffix)) = pat.split_once('*') {
                    if key.starts_with(prefix) && key.ends_with(suffix) && key.len() >= prefix.len() + suffix.len() {
                        let matched = &key[prefix.len()..key.len() - suffix.len()];
                        if let Some(target) = resolve_exports_value(val, 0) {
                            return Some(target.replace('*', matched));
                        }
                    }
                }
            }
            None
        }
    }
}

fn probe_node_file_inside_pkg(canon_pkg_dir: &Path, raw_rel: &str) -> Option<PathBuf> {
    let rel = raw_rel.trim().trim_start_matches("./");
    if rel.is_empty() || rel.contains('\0') {
        return None;
    }
    let base = canon_pkg_dir.join(rel);
    let mut candidates = vec![base.clone()];
    for ext in ["d.ts", "d.mts", "d.cts", "ts", "tsx", "mts", "js", "mjs", "cjs"] {
        candidates.push(PathBuf::from(format!("{}.{ext}", base.to_string_lossy())));
    }
    for idx in [
        "index.d.ts",
        "index.d.mts",
        "index.ts",
        "index.js",
        "index.mjs",
        "index.cjs",
    ] {
        candidates.push(base.join(idx));
    }
    for c in candidates {
        if let Ok(canon) = fs::canonicalize(&c) {
            if canon.starts_with(canon_pkg_dir) && canon.is_file() {
                return Some(canon);
            }
        }
    }
    None
}

fn resolve_in_node_pkg_dir(
    pkg_dir: &Path,
    pkg_name: &str,
    subpath: Option<&str>,
) -> Option<(PathBuf, String)> {
    let canon_pkg = fs::canonicalize(pkg_dir).ok()?;
    if !canon_pkg.is_dir() {
        return None;
    }
    let pkg_json: Option<serde_json::Value> = fs::read_to_string(canon_pkg.join("package.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok());
    let version = pkg_json
        .as_ref()
        .and_then(|v| v.get("version"))
        .and_then(|v| v.as_str());
    let origin = match version {
        Some(v) if !v.is_empty() => format!("{pkg_name}@{v}"),
        _ => pkg_name.to_string(),
    };

    if let Some(ref json) = pkg_json {
        if let Some(exports) = json.get("exports") {
            if let Some(target) = lookup_exports_target(exports, subpath) {
                if let Some(found) = probe_node_file_inside_pkg(&canon_pkg, &target) {
                    return Some((found, origin));
                }
            }
        }
    }

    if let Some(sub) = subpath {
        if let Some(found) = probe_node_file_inside_pkg(&canon_pkg, sub) {
            return Some((found, origin));
        }
        return None;
    }

    if let Some(ref json) = pkg_json {
        for field in ["types", "typings", "module", "main"] {
            if let Some(target) = json.get(field).and_then(|v| v.as_str()) {
                if let Some(found) = probe_node_file_inside_pkg(&canon_pkg, target) {
                    return Some((found, origin));
                }
            }
        }
    }

    for entry in ["index.d.ts", "index.ts", "index.js", "index.mjs", "index.cjs"] {
        if let Some(found) = probe_node_file_inside_pkg(&canon_pkg, entry) {
            return Some((found, origin));
        }
    }
    None
}

fn is_node_typed_file(path: &Path) -> bool {
    let lower = path
        .file_name()
        .and_then(|n| n.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    lower.ends_with(".d.ts")
        || lower.ends_with(".d.mts")
        || lower.ends_with(".d.cts")
        || lower.ends_with(".ts")
        || lower.ends_with(".tsx")
        || lower.ends_with(".mts")
        || lower.ends_with(".cts")
}

fn resolve_node_target(canon_cwd: &Path, query: &ExternalDependencyQuery) -> Option<CachedTarget> {
    let (pkg_name, subpath) = parse_node_specifier(&query.specifier)?;
    let t_pkg = types_pkg_name(&pkg_name);

    let search_dirs = collect_manifest_search_dirs(canon_cwd, &query.source_path);

    for dir in &search_dirs {
        let nm = dir.join("node_modules");
        if !nm.is_dir() {
            continue;
        }
        let pkg_dir = nm.join(&pkg_name);
        let has_pkg_dir = pkg_dir.is_dir();
        let mut level_js: Option<(PathBuf, String)> = None;

        if has_pkg_dir {
            if let Some((found, origin)) =
                resolve_in_node_pkg_dir(&pkg_dir, &pkg_name, subpath.as_deref())
            {
                if is_node_typed_file(&found) {
                    return Some(CachedTarget::File {
                        canon_path: found,
                        origin_label: Some(origin),
                        symbol: None,
                    });
                }
                level_js = Some((found, origin));
            }
        }

        let types_dir = nm.join("@types").join(&t_pkg);
        if types_dir.is_dir() {
            if let Some((found, origin)) =
                resolve_in_node_pkg_dir(&types_dir, &format!("@types/{t_pkg}"), subpath.as_deref())
            {
                return Some(CachedTarget::File {
                    canon_path: found,
                    origin_label: Some(origin),
                    symbol: None,
                });
            }
        }

        if let Some((found, origin)) = level_js {
            return Some(CachedTarget::File {
                canon_path: found,
                origin_label: Some(origin),
                symbol: None,
            });
        }

        if has_pkg_dir && pkg_dir.join("package.json").is_file() {
            return None;
        }
    }

    None
}

// ---------------------------------------------------------------------------
// F. Go External Dependency Resolution
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct GoRequire {
    module: String,
    version: String,
}

#[derive(Debug, Clone)]
struct GoReplace {
    old_module: String,
    new_target: String,
    new_version: Option<String>,
}

fn parse_go_mod(text: &str) -> (Vec<GoRequire>, Vec<GoReplace>) {
    let mut requires = Vec::new();
    let mut replaces = Vec::new();
    let mut in_require = false;
    let mut in_replace = false;

    for raw_line in text.lines() {
        let line = raw_line.split("//").next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        if in_require {
            if line == ")" {
                in_require = false;
                continue;
            }
            if let Some(req) = parse_go_require_pair(line) {
                requires.push(req);
            }
            continue;
        }
        if in_replace {
            if line == ")" {
                in_replace = false;
                continue;
            }
            if let Some(rep) = parse_go_replace_line(line) {
                replaces.push(rep);
            }
            continue;
        }
        if line.starts_with("require (") || line == "require(" {
            in_require = true;
        } else if let Some(rest) = line.strip_prefix("require ") {
            let trimmed = rest.trim();
            if trimmed == "(" {
                in_require = true;
            } else if let Some(req) = parse_go_require_pair(trimmed) {
                requires.push(req);
            }
        } else if line.starts_with("replace (") || line == "replace(" {
            in_replace = true;
        } else if let Some(rest) = line.strip_prefix("replace ") {
            let trimmed = rest.trim();
            if trimmed == "(" {
                in_replace = true;
            } else if let Some(rep) = parse_go_replace_line(trimmed) {
                replaces.push(rep);
            }
        }
    }
    (requires, replaces)
}

fn parse_go_require_pair(line: &str) -> Option<GoRequire> {
    let mut parts = line.split_whitespace();
    let module = parts.next()?.trim_matches('"');
    let version = parts.next()?.trim_matches('"');
    if module.is_empty() || version.is_empty() {
        return None;
    }
    Some(GoRequire {
        module: module.to_string(),
        version: version.to_string(),
    })
}

fn parse_go_replace_line(line: &str) -> Option<GoReplace> {
    let (lhs, rhs) = line.split_once("=>")?;
    let old_module = lhs.split_whitespace().next()?.trim_matches('"');
    let mut rhs_parts = rhs.split_whitespace();
    let new_target = rhs_parts.next()?.trim_matches('"');
    let new_version = rhs_parts
        .next()
        .map(|v| v.trim_matches('"').to_string())
        .filter(|v| !v.is_empty());
    if old_module.is_empty() || new_target.is_empty() {
        return None;
    }
    Some(GoReplace {
        old_module: old_module.to_string(),
        new_target: new_target.to_string(),
        new_version,
    })
}

fn go_escape_module_path(module: &str) -> String {
    let mut out = String::with_capacity(module.len());
    for ch in module.chars() {
        if ch.is_ascii_uppercase() {
            out.push('!');
            out.push(ch.to_ascii_lowercase());
        } else {
            out.push(ch);
        }
    }
    out
}

fn pick_go_file_in_pkg(pkg_dir: &Path, symbol: Option<&str>) -> Option<PathBuf> {
    if !pkg_dir.is_dir() {
        return None;
    }
    let Ok(rd) = fs::read_dir(pkg_dir) else {
        return None;
    };
    let mut go_files: Vec<PathBuf> = rd
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
        .map(|e| e.path())
        .filter(|p| {
            let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
            name.ends_with(".go") && !name.ends_with("_test.go")
        })
        .collect();
    if go_files.is_empty() {
        return None;
    }
    let pkg_name = pkg_dir.file_name().and_then(|n| n.to_str()).unwrap_or("");
    let preferred_name = format!("{pkg_name}.go");
    go_files.sort_by(|a, b| {
        let na = a.file_name().and_then(|n| n.to_str()).unwrap_or("");
        let nb = b.file_name().and_then(|n| n.to_str()).unwrap_or("");
        let rank = |n: &str| {
            if n == preferred_name {
                0
            } else if n == "doc.go" {
                2
            } else {
                1
            }
        };
        rank(na).cmp(&rank(nb)).then_with(|| na.cmp(nb))
    });

    if let Some(sym) = symbol {
        for file in go_files.iter().take(MAX_GO_PKG_FILES) {
            if fs::metadata(file).is_ok_and(|m| m.len() <= MAX_TEXT_BYTES as u64) {
                if let Ok(text) = fs::read_to_string(file) {
                    if find_symbol_line(&ExternalDependencyEcosystem::Go, &text, sym).is_some() {
                        return Some(file.clone());
                    }
                }
            }
        }
    }

    Some(go_files.remove(0))
}

fn resolve_go_target(
    canon_cwd: &Path,
    query: &ExternalDependencyQuery,
    env: &EnvContext,
) -> Option<CachedTarget> {
    let spec = query.specifier.trim().trim_matches('/');
    if spec.is_empty()
        || spec.contains('\0')
        || spec.contains('\\')
        || spec.split('/').any(|s| s.is_empty() || s == "." || s == "..")
    {
        return None;
    }
    let explicit_symbol = query
        .symbol
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mod_cache = env.go_mod_cache();

    // Walk up for go.mod
    for dir in collect_manifest_search_dirs(canon_cwd, &query.source_path) {
        let gomod_path = dir.join("go.mod");
        let Ok(text) = fs::read_to_string(&gomod_path) else {
            continue;
        };
        let (requires, replaces) = parse_go_mod(&text);

        // Longest matching module prefix in requires/replaces
        let mut best_match: Option<(usize, String, Option<String>)> = None;
        for req in &requires {
            if spec == req.module || spec.starts_with(&format!("{}/", req.module)) {
                let len = req.module.len();
                if best_match.as_ref().map_or(true, |m| len > m.0) {
                    best_match = Some((len, req.module.clone(), Some(req.version.clone())));
                }
            }
        }
        for rep in &replaces {
            if spec == rep.old_module || spec.starts_with(&format!("{}/", rep.old_module)) {
                let len = rep.old_module.len();
                if best_match.as_ref().map_or(true, |m| len >= m.0) {
                    best_match = Some((len, rep.old_module.clone(), rep.new_version.clone()));
                }
            }
        }

        if let Some((_, matched_mod, req_ver)) = best_match {
            let subpkg = spec
                .strip_prefix(&matched_mod)
                .unwrap_or("")
                .trim_start_matches('/');

            if let Some(rep) = replaces.iter().find(|r| r.old_module == matched_mod) {
                if rep.new_version.is_none()
                    && (rep.new_target.starts_with('.') || rep.new_target.starts_with('/'))
                {
                    let base = if rep.new_target.starts_with('/') {
                        PathBuf::from(&rep.new_target)
                    } else {
                        dir.join(&rep.new_target)
                    };
                    let target_dir = if subpkg.is_empty() {
                        base
                    } else {
                        base.join(subpkg)
                    };
                    if let Some(file) = pick_go_file_in_pkg(&target_dir, explicit_symbol) {
                        if let Ok(canon) = fs::canonicalize(file) {
                            return Some(CachedTarget::File {
                                canon_path: canon,
                                origin_label: Some(matched_mod),
                                symbol: None,
                            });
                        }
                    }
                } else if let (Some(cache), Some(ver)) =
                    (mod_cache.as_ref(), rep.new_version.as_deref())
                {
                    let escaped = go_escape_module_path(&rep.new_target);
                    let mod_root = cache.join(format!("{escaped}@{ver}"));
                    let target_dir = if subpkg.is_empty() {
                        mod_root
                    } else {
                        mod_root.join(subpkg)
                    };
                    if let Some(file) = pick_go_file_in_pkg(&target_dir, explicit_symbol) {
                        if let Ok(canon) = fs::canonicalize(file) {
                            return Some(CachedTarget::File {
                                canon_path: canon,
                                origin_label: Some(format!("{}@{ver}", rep.new_target)),
                                symbol: None,
                            });
                        }
                    }
                }
            }

            if let (Some(cache), Some(ver)) = (mod_cache.as_ref(), req_ver.as_deref()) {
                let escaped = go_escape_module_path(&matched_mod);
                let mod_root = cache.join(format!("{escaped}@{ver}"));
                let target_dir = if subpkg.is_empty() {
                    mod_root
                } else {
                    mod_root.join(subpkg)
                };
                if let Some(file) = pick_go_file_in_pkg(&target_dir, explicit_symbol) {
                    if let Ok(canon) = fs::canonicalize(file) {
                        return Some(CachedTarget::File {
                            canon_path: canon,
                            origin_label: Some(format!("{matched_mod}@{ver}")),
                            symbol: None,
                        });
                    }
                }
            }
        }
    }

    // Stdlib fallback (no dot in first path segment, e.g. net/http, fmt, encoding/json)
    let first_seg = spec.split('/').next().unwrap_or("");
    if !first_seg.contains('.') {
        if let Some(stdlib_src) = env.go_stdlib_src() {
            let pkg_dir = stdlib_src.join(spec);
            if let Some(file) = pick_go_file_in_pkg(&pkg_dir, explicit_symbol) {
                if let Ok(canon) = fs::canonicalize(file) {
                    return Some(CachedTarget::File {
                        canon_path: canon,
                        origin_label: Some(format!("Go stdlib · {spec}")),
                        symbol: None,
                    });
                }
            }
        }
    }

    // Transitive Go module cache probe (longest prefix matching `<escaped>@v*`)
    if let Some(cache) = mod_cache.as_ref() {
        let segs: Vec<&str> = spec.split('/').collect();
        for len in (1..=segs.len()).rev() {
            let mod_candidate = segs[..len].join("/");
            let subpkg = segs[len..].join("/");
            let escaped = go_escape_module_path(&mod_candidate);
            let Some((parent_rel, leaf)) = escaped.rsplit_once('/') else {
                continue;
            };
            let parent_dir = cache.join(parent_rel);
            if !parent_dir.is_dir() {
                continue;
            }
            let prefix = format!("{leaf}@");
            let mut versions: Vec<(String, PathBuf)> = fs::read_dir(&parent_dir)
                .ok()
                .into_iter()
                .flatten()
                .flatten()
                .filter_map(|e| {
                    let name = e.file_name().to_string_lossy().into_owned();
                    let ver = name.strip_prefix(&prefix)?;
                    Some((ver.to_string(), e.path()))
                })
                .collect();
            versions.sort_by(|a, b| version_sort_key(&b.0).cmp(&version_sort_key(&a.0)));
            for (ver, mod_dir) in versions.into_iter().take(3) {
                let target_dir = if subpkg.is_empty() {
                    mod_dir
                } else {
                    mod_dir.join(&subpkg)
                };
                if let Some(file) = pick_go_file_in_pkg(&target_dir, explicit_symbol) {
                    if let Ok(canon) = fs::canonicalize(file) {
                        return Some(CachedTarget::File {
                            canon_path: canon,
                            origin_label: Some(format!("{mod_candidate}@{ver}")),
                            symbol: None,
                        });
                    }
                }
            }
        }
    }

    None
}

// ---------------------------------------------------------------------------
// Symbol Declaration Line Lookup
// ---------------------------------------------------------------------------

fn is_ident_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '$'
}

fn contains_whole_ident(haystack: &str, ident: &str) -> bool {
    if ident.is_empty() || haystack.len() < ident.len() {
        return false;
    }
    let bytes = haystack.as_bytes();
    let needle = ident.as_bytes();
    let mut from = 0;
    while from + needle.len() <= bytes.len() {
        let Some(pos) = haystack[from..].find(ident) else {
            break;
        };
        let idx = from + pos;
        let end = idx + needle.len();
        let left_ok = idx == 0 || !is_ident_char(bytes[idx - 1] as char);
        let right_ok = end == bytes.len() || !is_ident_char(bytes[end] as char);
        if left_ok && right_ok {
            return true;
        }
        from = idx + 1;
    }
    false
}

fn find_symbol_line(
    ecosystem: &ExternalDependencyEcosystem,
    content: &str,
    symbol: &str,
) -> Option<usize> {
    let sym = symbol.trim();
    if sym.is_empty() {
        return None;
    }
    for (idx, line) in content.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty()
            || trimmed.starts_with("//")
            || trimmed.starts_with('#')
            || trimmed.starts_with('*')
            || trimmed.starts_with("/*")
        {
            continue;
        }
        if !contains_whole_ident(trimmed, sym) {
            continue;
        }
        let is_decl = match ecosystem {
            ExternalDependencyEcosystem::Jvm => {
                trimmed.contains(&format!("class {sym}"))
                    || trimmed.contains(&format!("interface {sym}"))
                    || trimmed.contains(&format!("enum {sym}"))
                    || trimmed.contains(&format!("record {sym}"))
                    || trimmed.contains(&format!("@interface {sym}"))
                    || trimmed.contains(&format!("object {sym}"))
                    || trimmed.contains(&format!("fun {sym}"))
                    || trimmed.contains(&format!(" {sym}("))
                    || trimmed.contains(&format!(" {sym};"))
                    || trimmed.contains(&format!(" {sym} ="))
            }
            ExternalDependencyEcosystem::Rust => {
                for kw in [
                    "fn ",
                    "struct ",
                    "enum ",
                    "trait ",
                    "type ",
                    "const ",
                    "static ",
                    "mod ",
                    "macro_rules! ",
                ] {
                    if trimmed.contains(&format!("{kw}{sym}")) {
                        return Some(idx + 1);
                    }
                }
                false
            }
            ExternalDependencyEcosystem::Python => {
                trimmed.starts_with(&format!("def {sym}("))
                    || trimmed.starts_with(&format!("async def {sym}("))
                    || trimmed.starts_with(&format!("class {sym}("))
                    || trimmed.starts_with(&format!("class {sym}:"))
                    || trimmed.starts_with(&format!("{sym} ="))
                    || trimmed.starts_with(&format!("{sym}:"))
            }
            ExternalDependencyEcosystem::Node => {
                for kw in [
                    "function ",
                    "class ",
                    "interface ",
                    "type ",
                    "enum ",
                    "const ",
                    "let ",
                    "var ",
                    "namespace ",
                    "declare function ",
                    "declare class ",
                    "declare const ",
                ] {
                    if trimmed.contains(&format!("{kw}{sym}")) {
                        return Some(idx + 1);
                    }
                }
                false
            }
            ExternalDependencyEcosystem::Go => {
                trimmed.starts_with(&format!("func {sym}("))
                    || trimmed.starts_with(&format!("func {sym}["))
                    || (trimmed.starts_with("func (")
                        && (trimmed.contains(&format!(") {sym}("))
                            || trimmed.contains(&format!(") {sym}["))))
                    || trimmed.starts_with(&format!("type {sym} "))
                    || trimmed.starts_with(&format!("type {sym}["))
                    || trimmed.starts_with(&format!("var {sym} "))
                    || trimmed.starts_with(&format!("var {sym}="))
                    || trimmed.starts_with(&format!("const {sym} "))
                    || trimmed.starts_with(&format!("const {sym}="))
                    || (line.starts_with('\t')
                        && (trimmed.starts_with(&format!("{sym} "))
                            || trimmed.starts_with(&format!("{sym}="))))
            }
        };
        if is_decl {
            return Some(idx + 1);
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Unit Tests (100% Self-Contained Temporary Fixtures, Zero External Network)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(1);
        let id = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "helm-ext-deps-{label}-{}-{id}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn crc32(bytes: &[u8]) -> u32 {
        let mut crc: u32 = 0xFFFF_FFFF;
        for &b in bytes {
            crc ^= b as u32;
            for _ in 0..8 {
                let mask = (crc & 1).wrapping_neg();
                crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
            }
        }
        !crc
    }

    /// Build a valid uncompressed (STORE, method 0) ZIP/JAR archive in memory so tests work
    /// with both our pure-Rust CD scanner and `/usr/bin/unzip`.
    fn write_test_jar(path: &Path, entries: &[(&str, &[u8])]) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        let mut buf: Vec<u8> = Vec::new();
        let mut central: Vec<u8> = Vec::new();

        for &(name, data) in entries {
            let name_bytes = name.as_bytes();
            let offset = buf.len() as u32;
            let crc = crc32(data);
            let size = data.len() as u32;

            // Local file header
            buf.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
            buf.extend_from_slice(&20u16.to_le_bytes()); // version needed
            buf.extend_from_slice(&0u16.to_le_bytes()); // flags
            buf.extend_from_slice(&0u16.to_le_bytes()); // compression: store
            buf.extend_from_slice(&0u16.to_le_bytes()); // mod time
            buf.extend_from_slice(&0u16.to_le_bytes()); // mod date
            buf.extend_from_slice(&crc.to_le_bytes());
            buf.extend_from_slice(&size.to_le_bytes());
            buf.extend_from_slice(&size.to_le_bytes());
            buf.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
            buf.extend_from_slice(&0u16.to_le_bytes()); // extra len
            buf.extend_from_slice(name_bytes);
            buf.extend_from_slice(data);

            // Central directory header
            central.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
            central.extend_from_slice(&20u16.to_le_bytes()); // version made by
            central.extend_from_slice(&20u16.to_le_bytes()); // version needed
            central.extend_from_slice(&0u16.to_le_bytes()); // flags
            central.extend_from_slice(&0u16.to_le_bytes()); // compression: store
            central.extend_from_slice(&0u16.to_le_bytes()); // mod time
            central.extend_from_slice(&0u16.to_le_bytes()); // mod date
            central.extend_from_slice(&crc.to_le_bytes());
            central.extend_from_slice(&size.to_le_bytes());
            central.extend_from_slice(&size.to_le_bytes());
            central.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes()); // extra len
            central.extend_from_slice(&0u16.to_le_bytes()); // comment len
            central.extend_from_slice(&0u16.to_le_bytes()); // disk start
            central.extend_from_slice(&0u16.to_le_bytes()); // internal attrs
            central.extend_from_slice(&0u32.to_le_bytes()); // external attrs
            central.extend_from_slice(&offset.to_le_bytes());
            central.extend_from_slice(name_bytes);
        }

        let cd_offset = buf.len() as u32;
        let cd_size = central.len() as u32;
        let count = entries.len() as u16;
        buf.extend_from_slice(&central);

        // End of central directory record
        buf.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes()); // disk number
        buf.extend_from_slice(&0u16.to_le_bytes()); // start disk
        buf.extend_from_slice(&count.to_le_bytes());
        buf.extend_from_slice(&count.to_le_bytes());
        buf.extend_from_slice(&cd_size.to_le_bytes());
        buf.extend_from_slice(&cd_offset.to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes()); // comment len

        fs::write(path, buf).unwrap();
    }

    #[test]
    fn zip_cd_scanner_finds_java_and_class_entries_and_ignores_corrupt_files() {
        let dir = temp_dir("zip-scan");
        let jar = dir.join("demo-lib-1.0.0.jar");
        write_test_jar(
            &jar,
            &[
                ("com/example/dep/WidgetParam.java", b"package com.example.dep;\npublic class WidgetParam {}\n"),
                ("com/example/dep/WidgetParam.class", b"\xCA\xFE\xBA\xBE"),
                ("com/example/dep/WidgetParam$Builder.class", b"\xCA\xFE\xBA\xBE"),
            ],
        );

        assert!(zip_has_entry(&jar, "com/example/dep/WidgetParam.java"));
        assert!(zip_has_entry(&jar, "com/example/dep/WidgetParam.class"));
        assert!(!zip_has_entry(&jar, "com/example/dep/Missing.java"));

        let inners = zip_matching_entries(
            &jar,
            |n| n.starts_with("com/example/dep/WidgetParam$") && n.ends_with(".class"),
            10,
        );
        assert_eq!(inners, vec!["com/example/dep/WidgetParam$Builder.class"]);

        // Malformed/truncated file returns false without panicking.
        let bad_jar = dir.join("corrupt.jar");
        fs::write(&bad_jar, b"not a zip at all").unwrap();
        assert!(!zip_has_entry(&bad_jar, "com/example/Foo.java"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn maven_pom_resolution_supports_properties_multirepo_sources_and_transitive_probe() {
        let root = temp_dir("maven");
        let ws = root.join("workspace");
        let m2 = root.join("m2");
        fs::create_dir_all(ws.join("service-a/sub-mod/src/main/java/com/example/app")).unwrap();
        fs::create_dir_all(&m2).unwrap();

        // Parent pom in multi-repo sub-repo `service-a/pom.xml`
        fs::write(
            ws.join("service-a/pom.xml"),
            r#"<project>
                <!-- <dependency><groupId>com.ignored</groupId><artifactId>nope</artifactId></dependency> -->
                <properties>
                    <demo.version>2.3.4</demo.version>
                </properties>
                <dependencyManagement>
                    <dependencies>
                        <dependency>
                            <groupId>com.example.dep</groupId>
                            <artifactId>demo-lib</artifactId>
                            <version>${demo.version}</version>
                        </dependency>
                    </dependencies>
                </dependencyManagement>
            </project>"#,
        )
        .unwrap();

        // Child module pom inheriting version from dependencyManagement
        fs::write(
            ws.join("service-a/sub-mod/pom.xml"),
            r#"<project>
                <parent><relativePath>../pom.xml</relativePath></parent>
                <dependencies>
                    <dependency>
                        <groupId>com.example.dep</groupId>
                        <artifactId>demo-lib</artifactId>
                    </dependency>
                </dependencies>
            </project>"#,
        )
        .unwrap();
        fs::write(
            ws.join("service-a/sub-mod/src/main/java/com/example/app/App.java"),
            "package com.example.app;\npublic class App {}\n",
        )
        .unwrap();

        // Direct dependency with BOTH .jar and -sources.jar -> must prefer -sources.jar!
        let dep_dir = m2.join("com/example/dep/demo-lib/2.3.4");
        write_test_jar(
            &dep_dir.join("demo-lib-2.3.4.jar"),
            &[("com/example/dep/WidgetParam.class", b"\xCA\xFE\xBA\xBE")],
        );
        write_test_jar(
            &dep_dir.join("demo-lib-2.3.4-sources.jar"),
            &[(
                "com/example/dep/WidgetParam.java",
                b"package com.example.dep;\npublic class WidgetParam {\n    public String getCode() { return \"ok\"; }\n}\n",
            )],
        );

        // Transitive dependency NOT declared in pom.xml -> found via Tier 2 package-prefix probe!
        let trans_dir = m2.join("com/example/extra/extra-core/1.5.0");
        write_test_jar(
            &trans_dir.join("extra-core-1.5.0-sources.jar"),
            &[(
                "com/example/extra/HelperUtil.java",
                b"package com.example.extra;\npublic final class HelperUtil {}\n",
            )],
        );

        let env = EnvContext {
            m2_repo: Some(m2.clone()),
            ..Default::default()
        };

        // 1. Direct dependency resolved via pom.xml + dependencyManagement + ${demo.version}
        let q1 = ExternalDependencyQuery {
            ecosystem: ExternalDependencyEcosystem::Jvm,
            specifier: "com/example/dep/WidgetParam".to_string(),
            symbol: Some("getCode".to_string()),
            extra_packages: None,
            source_path: "service-a/sub-mod/src/main/java/com/example/app/App.java".to_string(),
        };
        let r1 = resolve_external_dependency_with_env(&ws, &q1, &env, false)
            .unwrap()
            .expect("should resolve direct maven dep");
        assert!(r1.path.ends_with("demo-lib-2.3.4-sources.jar!com/example/dep/WidgetParam.java"));
        assert_eq!(r1.content.is_decompiled, Some(false));
        assert_eq!(r1.content.origin_label.as_deref(), Some("demo-lib-2.3.4-sources.jar"));
        assert_eq!(r1.content.language.as_deref(), Some("java"));
        assert_eq!(r1.line, Some(3));
        assert!(r1.content.content.unwrap().contains("class WidgetParam"));

        // 2. Bare class name + extra_packages + Tier 2 transitive package-prefix fallback
        let q2 = ExternalDependencyQuery {
            ecosystem: ExternalDependencyEcosystem::Jvm,
            specifier: "HelperUtil".to_string(),
            symbol: None,
            extra_packages: Some(vec!["com.example.extra".to_string()]),
            source_path: "service-a/sub-mod/src/main/java/com/example/app/App.java".to_string(),
        };
        let r2 = resolve_external_dependency_with_env(&ws, &q2, &env, false)
            .unwrap()
            .expect("should resolve transitive maven dep");
        assert!(r2.path.ends_with("extra-core-1.5.0-sources.jar!com/example/extra/HelperUtil.java"));
        assert_eq!(r2.content.is_decompiled, Some(false));
        assert_eq!(r2.content.origin_label.as_deref(), Some("extra-core-1.5.0-sources.jar"));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn read_jar_entry_enforces_security_boundaries_and_reads_valid_sources() {
        let root = temp_dir("jar-sec");
        let ws = root.join("ws");
        let m2 = root.join("m2");
        let outside = root.join("outside");
        fs::create_dir_all(&ws).unwrap();
        fs::create_dir_all(&m2).unwrap();
        fs::create_dir_all(&outside).unwrap();

        let allowed_jar = m2.join("com/example/demo-lib-1.0-sources.jar");
        write_test_jar(
            &allowed_jar,
            &[
                ("com/example/Foo.java", b"package com.example;\npublic class Foo {}\n"),
                ("META-INF/MANIFEST.MF", b"Manifest-Version: 1.0\n"),
            ],
        );

        let outside_jar = outside.join("untrusted.jar");
        write_test_jar(&outside_jar, &[("com/example/Foo.java", b"class Foo {}")]);

        let env = EnvContext {
            m2_repo: Some(m2.clone()),
            ..Default::default()
        };

        let canon_allowed = fs::canonicalize(&allowed_jar).unwrap();
        let canon_outside = fs::canonicalize(&outside_jar).unwrap();

        // Valid source entry inside m2 succeeds.
        let ok = read_jar_entry_with_env(
            &ws,
            &format!("jar:{}!com/example/Foo.java", to_posix_rel(&canon_allowed)),
            &env,
        )
        .unwrap();
        assert_eq!(ok.is_decompiled, Some(false));
        assert_eq!(ok.origin_label.as_deref(), Some("demo-lib-1.0-sources.jar"));
        assert_eq!(ok.stamp.as_deref(), Some("virtual"));
        assert!(ok.content.unwrap().contains("class Foo"));

        // Reject jar outside allowed roots.
        assert!(read_jar_entry_with_env(
            &ws,
            &format!("jar:{}!com/example/Foo.java", to_posix_rel(&canon_outside)),
            &env,
        )
        .is_err());

        // Reject entry path traversal, globs, leading slash, and non-source extensions.
        for bad_entry in [
            "../etc/passwd.java",
            "com/../Foo.java",
            "/com/example/Foo.java",
            "com/example/*.java",
            "com/example/Foo?.java",
            "com/example/[F]oo.java",
            "META-INF/MANIFEST.MF",
        ] {
            assert!(
                read_jar_entry_with_env(
                    &ws,
                    &format!("jar:{}!{bad_entry}", to_posix_rel(&canon_allowed)),
                    &env,
                )
                .is_err(),
                "expected rejection for {bad_entry}"
            );
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rust_resolution_handles_cargo_lock_normalization_and_submodules() {
        let root = temp_dir("rust");
        let ws = root.join("ws");
        let cargo_home = root.join("cargo-home");
        fs::create_dir_all(ws.join("backend/src")).unwrap();

        fs::write(
            ws.join("backend/Cargo.toml"),
            r#"[package]
name = "demo-app"
version = "0.1.0"

[dependencies]
my_serde = { package = "demo-serde", version = "1.2.0" }
"#,
        )
        .unwrap();
        fs::write(
            ws.join("backend/Cargo.lock"),
            r#"version = 3

[[package]]
name = "demo-serde"
version = "1.2.0"
"#,
        )
        .unwrap();
        fs::write(ws.join("backend/src/main.rs"), "fn main() {}\n").unwrap();

        let crate_src = cargo_home.join("registry/src/index.example/demo-serde-1.2.0/src");
        fs::create_dir_all(crate_src.join("de")).unwrap();
        fs::write(crate_src.join("lib.rs"), "pub mod de;\n").unwrap();
        fs::write(
            crate_src.join("de/mod.rs"),
            "// Deserialize trait\npub trait Deserialize {\n    fn deserialize();\n}\n",
        )
        .unwrap();

        let env = EnvContext {
            cargo_home: Some(cargo_home),
            ..Default::default()
        };

        let query = ExternalDependencyQuery {
            ecosystem: ExternalDependencyEcosystem::Rust,
            specifier: "my_serde::de::Deserialize".to_string(),
            symbol: None,
            extra_packages: None,
            source_path: "backend/src/main.rs".to_string(),
        };
        let resolved = resolve_external_dependency_with_env(&ws, &query, &env, false)
            .unwrap()
            .expect("should resolve renamed rust crate submodule");
        assert!(resolved.path.starts_with("external:"));
        assert!(resolved.path.ends_with("/demo-serde-1.2.0/src/de/mod.rs"));
        assert_eq!(resolved.content.origin_label.as_deref(), Some("demo-serde 1.2.0"));
        assert_eq!(resolved.line, Some(2));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn python_resolution_handles_venv_module_package_and_symbol_in_parent() {
        let root = temp_dir("python");
        let ws = root.join("ws");
        fs::create_dir_all(ws.join("api/src")).unwrap();
        fs::write(ws.join("api/src/app.py"), "import requests\n").unwrap();

        let sp = ws.join("api/.venv/lib/python3.12/site-packages");
        fs::create_dir_all(sp.join("requests")).unwrap();
        fs::write(
            sp.join("requests/__init__.py"),
            "from .sessions import Session\n",
        )
        .unwrap();
        fs::write(
            sp.join("requests/sessions.py"),
            "class Session:\n    def get(self, url):\n        pass\n",
        )
        .unwrap();

        let env = EnvContext::default();

        // 1. Submodule .py
        let q1 = ExternalDependencyQuery {
            ecosystem: ExternalDependencyEcosystem::Python,
            specifier: "requests.sessions".to_string(),
            symbol: Some("Session".to_string()),
            extra_packages: None,
            source_path: "api/src/app.py".to_string(),
        };
        let r1 = resolve_external_dependency_with_env(&ws, &q1, &env, false)
            .unwrap()
            .expect("should resolve python submodule");
        assert!(r1.path.ends_with("requests/sessions.py"));
        assert_eq!(r1.content.origin_label.as_deref(), Some("site-packages · requests"));
        assert_eq!(r1.line, Some(1));

        // 2. Package __init__.py
        let q2 = ExternalDependencyQuery {
            ecosystem: ExternalDependencyEcosystem::Python,
            specifier: "requests".to_string(),
            symbol: None,
            extra_packages: None,
            source_path: "api/src/app.py".to_string(),
        };
        let r2 = resolve_external_dependency_with_env(&ws, &q2, &env, false)
            .unwrap()
            .expect("should resolve python package __init__.py");
        assert!(r2.path.ends_with("requests/__init__.py"));

        // 3. Symbol as trailing dotted segment (`requests.sessions.Session`)
        let q3 = ExternalDependencyQuery {
            ecosystem: ExternalDependencyEcosystem::Python,
            specifier: "requests.sessions.Session".to_string(),
            symbol: None,
            extra_packages: None,
            source_path: "api/src/app.py".to_string(),
        };
        let r3 = resolve_external_dependency_with_env(&ws, &q3, &env, false)
            .unwrap()
            .expect("should resolve symbol inside parent python module");
        assert!(r3.path.ends_with("requests/sessions.py"));
        assert_eq!(r3.line, Some(1));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn node_resolution_handles_types_exports_scoped_pkg_and_subpaths() {
        let root = temp_dir("node");
        let ws = root.join("ws");
        fs::create_dir_all(ws.join("web/src")).unwrap();
        fs::write(ws.join("web/src/index.ts"), "import '@scope/kit/core';\n").unwrap();

        let scoped_pkg = ws.join("web/node_modules/@scope/kit");
        fs::create_dir_all(scoped_pkg.join("dist")).unwrap();
        fs::write(
            scoped_pkg.join("package.json"),
            r#"{
                "name": "@scope/kit",
                "version": "3.1.0",
                "exports": {
                    ".": { "types": "./dist/index.d.ts", "import": "./dist/index.js" },
                    "./core": { "types": "./dist/core.d.ts", "import": "./dist/core.js" }
                }
            }"#,
        )
        .unwrap();
        fs::write(
            scoped_pkg.join("dist/index.d.ts"),
            "export interface KitRoot {}\n",
        )
        .unwrap();
        fs::write(
            scoped_pkg.join("dist/core.d.ts"),
            "export declare function invokeCore(cmd: string): Promise<void>;\n",
        )
        .unwrap();

        let env = EnvContext::default();

        // Scoped package + subpath via exports["./core"].types
        let q1 = ExternalDependencyQuery {
            ecosystem: ExternalDependencyEcosystem::Node,
            specifier: "@scope/kit/core".to_string(),
            symbol: Some("invokeCore".to_string()),
            extra_packages: None,
            source_path: "web/src/index.ts".to_string(),
        };
        let r1 = resolve_external_dependency_with_env(&ws, &q1, &env, false)
            .unwrap()
            .expect("should resolve scoped node subpath");
        assert_eq!(r1.path, "web/node_modules/@scope/kit/dist/core.d.ts");
        assert_eq!(r1.content.origin_label.as_deref(), Some("@scope/kit@3.1.0"));
        assert_eq!(r1.line, Some(1));

        // Package root via exports["."].types
        let q2 = ExternalDependencyQuery {
            ecosystem: ExternalDependencyEcosystem::Node,
            specifier: "@scope/kit".to_string(),
            symbol: Some("KitRoot".to_string()),
            extra_packages: None,
            source_path: "web/src/index.ts".to_string(),
        };
        let r2 = resolve_external_dependency_with_env(&ws, &q2, &env, false)
            .unwrap()
            .expect("should resolve scoped node root");
        assert_eq!(r2.path, "web/node_modules/@scope/kit/dist/index.d.ts");
        assert_eq!(r2.line, Some(1));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn go_resolution_handles_gomod_case_escaping_and_symbol_file_matching() {
        let root = temp_dir("go");
        let ws = root.join("ws");
        let mod_cache = root.join("gomodcache");
        fs::create_dir_all(ws.join("gateway/cmd")).unwrap();
        fs::write(ws.join("gateway/cmd/main.go"), "package main\n").unwrap();
        fs::write(
            ws.join("gateway/go.mod"),
            r#"module example.com/gateway

go 1.22

require (
    github.com/ExampleOrg/DemoPkg v1.4.2 // indirect
)
"#,
        )
        .unwrap();

        // Go module cache escapes uppercase letters as !<lower>
        let pkg_dir = mod_cache.join("github.com/!example!org/!demo!pkg@v1.4.2/client");
        fs::create_dir_all(&pkg_dir).unwrap();
        fs::write(
            pkg_dir.join("client.go"),
            "package client\n\ntype Config struct{}\n",
        )
        .unwrap();
        fs::write(
            pkg_dir.join("dial.go"),
            "package client\n\nfunc Dial(addr string) error {\n\treturn nil\n}\n",
        )
        .unwrap();
        fs::write(
            pkg_dir.join("dial_test.go"),
            "package client\nfunc Dial() {}\n",
        )
        .unwrap();

        let env = EnvContext {
            go_mod_cache: Some(mod_cache),
            ..Default::default()
        };

        let query = ExternalDependencyQuery {
            ecosystem: ExternalDependencyEcosystem::Go,
            specifier: "github.com/ExampleOrg/DemoPkg/client".to_string(),
            symbol: Some("Dial".to_string()),
            extra_packages: None,
            source_path: "gateway/cmd/main.go".to_string(),
        };
        let resolved = resolve_external_dependency_with_env(&ws, &query, &env, false)
            .unwrap()
            .expect("should resolve go module with case escaping and symbol matching");
        assert!(resolved.path.starts_with("external:"));
        assert!(resolved.path.ends_with("/client/dial.go"));
        assert_eq!(
            resolved.content.origin_label.as_deref(),
            Some("github.com/ExampleOrg/DemoPkg@v1.4.2")
        );
        assert_eq!(resolved.line, Some(3));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn bounded_decompile_cache_evicts_by_count_and_byte_budget() {
        let mut cache = DecompileCache::default();
        let make_key = |i: usize| DecompileCacheKey {
            jar_path: format!("/repo/lib-{i}.jar"),
            entry_path: format!("com/example/C{i}.class"),
            jar_stamp: "1:100".to_string(),
        };

        // 1. Entry count eviction (> MAX_DECOMPILE_ENTRIES = 16)
        for i in 0..20 {
            cache.insert(make_key(i), format!("class C{i} {{}}"), false);
        }
        assert_eq!(cache.entries.len(), MAX_DECOMPILE_ENTRIES);
        assert!(cache.get(&make_key(0)).is_none());
        assert!(cache.get(&make_key(3)).is_none());
        assert!(cache.get(&make_key(4)).is_some());
        assert!(cache.get(&make_key(19)).is_some());

        // 2. Byte budget eviction (> MAX_DECOMPILE_BYTES = 2 MB)
        let mut byte_cache = DecompileCache::default();
        let chunk = "a".repeat(800 * 1024); // 800 KB each
        byte_cache.insert(make_key(100), chunk.clone(), false);
        byte_cache.insert(make_key(101), chunk.clone(), false);
        assert_eq!(byte_cache.entries.len(), 2);
        // Adding a third 800 KB entry exceeds 2 MB -> evicts oldest (100)
        byte_cache.insert(make_key(102), chunk, false);
        assert!(byte_cache.total_bytes <= MAX_DECOMPILE_BYTES);
        assert!(byte_cache.get(&make_key(100)).is_none());
        assert!(byte_cache.get(&make_key(101)).is_some());
        assert!(byte_cache.get(&make_key(102)).is_some());
    }

    #[test]
    fn resolve_cache_hit_preserves_symbol_line_and_path() {
        let root = temp_dir("cache-hit-line");
        let ws = root.join("workspace");
        let m2 = root.join("m2");
        fs::create_dir_all(ws.join("src/main/java/com/example/app")).unwrap();
        fs::create_dir_all(&m2).unwrap();

        fs::write(
            ws.join("pom.xml"),
            r#"<project>
                <dependencies>
                    <dependency>
                        <groupId>com.example.dep</groupId>
                        <artifactId>cache-lib</artifactId>
                        <version>1.0.0</version>
                    </dependency>
                </dependencies>
            </project>"#,
        )
        .unwrap();
        fs::write(
            ws.join("src/main/java/com/example/app/App.java"),
            "package com.example.app;\npublic class App {}\n",
        )
        .unwrap();

        let dep_dir = m2.join("com/example/dep/cache-lib/1.0.0");
        write_test_jar(
            &dep_dir.join("cache-lib-1.0.0-sources.jar"),
            &[(
                "com/example/dep/DemoService.java",
                b"package com.example.dep;\npublic class DemoService {\n    public void execute() {}\n}\n",
            )],
        );

        let env = EnvContext {
            m2_repo: Some(m2),
            ..Default::default()
        };

        let query = ExternalDependencyQuery {
            ecosystem: ExternalDependencyEcosystem::Jvm,
            specifier: "com/example/dep/DemoService".to_string(),
            symbol: Some("execute".to_string()),
            extra_packages: None,
            source_path: "src/main/java/com/example/app/App.java".to_string(),
        };

        // First call: cache MISS
        let first = resolve_external_dependency_with_env(&ws, &query, &env, true)
            .unwrap()
            .expect("cache miss should resolve dependency");
        assert_eq!(first.line, Some(3));

        // Second call: cache HIT
        let second = resolve_external_dependency_with_env(&ws, &query, &env, true)
            .unwrap()
            .expect("cache hit should resolve dependency");
        assert_eq!(second.path, first.path);
        assert_eq!(second.line, first.line);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn jbr_java_for_decompiler_jar_locates_bundled_runtime() {
        let root = temp_dir("idea-jbr");
        let app_contents = root.join("IntelliJ IDEA.app/Contents");
        let jar = app_contents.join("plugins/java-decompiler/lib/java-decompiler.jar");
        fs::create_dir_all(jar.parent().unwrap()).unwrap();
        fs::write(&jar, b"").unwrap();

        assert_eq!(jbr_java_for_decompiler_jar(&jar), None);

        let jbr_java = app_contents.join("jbr/Contents/Home/bin/java");
        fs::create_dir_all(jbr_java.parent().unwrap()).unwrap();
        fs::write(&jbr_java, b"").unwrap();

        assert_eq!(jbr_java_for_decompiler_jar(&jar), Some(jbr_java));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn maven_child_overrides_parent_versions_and_inherited_properties() {
        let root = temp_dir("maven-child-override");
        let _cleanup = TempDirGuard(root.clone());
        let ws = root.join("workspace");
        fs::create_dir_all(ws.join("module/src")).unwrap();
        let parent = ws.join("pom.xml");
        let child = ws.join("module/pom.xml");
        let dependency = |version: &str| format!(
            "<dependencies><dependency><groupId>com.example</groupId><artifactId>demo-lib</artifactId><version>{version}</version></dependency></dependencies>"
        );
        let assert_version = |expected: &str| {
            let canon_ws = canonicalize_cwd(&ws).unwrap();
            let (coords, _) = collect_jvm_coordinates(&canon_ws, "module/src/App.java");
            let actual = coords.iter().find(|coord| coord.artifact_id == "demo-lib").unwrap();
            assert_eq!(actual.version.as_deref(), Some(expected));
        };

        fs::write(&parent, format!("<project>{}</project>", dependency("1.0.0"))).unwrap();
        fs::write(&child, format!("<project>{}</project>", dependency("2.0.0"))).unwrap();
        assert_version("2.0.0");

        fs::write(&parent, format!(
            "<project><properties><lib.version>1.0.0</lib.version></properties>{}</project>",
            dependency("${lib.version}")
        )).unwrap();
        fs::write(&child, "<project><properties><lib.version>2.0.0</lib.version></properties></project>").unwrap();
        assert_version("2.0.0");

        fs::write(&parent, format!(
            "<project><dependencyManagement>{}</dependencyManagement>{}</project>",
            dependency("1.0.0"), dependency("")
        )).unwrap();
        fs::write(&child, format!(
            "<project><dependencyManagement>{}</dependencyManagement></project>", dependency("2.0.0")
        )).unwrap();
        assert_version("2.0.0");
    }

    #[test]
    fn resolve_cache_does_not_cache_misses_and_resolves_after_install() {
        let root = temp_dir("cache-miss-install");
        let ws = root.join("workspace");
        fs::create_dir_all(ws.join("app/src")).unwrap();
        fs::write(ws.join("app/src/index.ts"), "import 'demo-pkg';\n").unwrap();

        let env = EnvContext::default();
        let query = ExternalDependencyQuery {
            ecosystem: ExternalDependencyEcosystem::Node,
            specifier: "demo-pkg".to_string(),
            symbol: Some("hello".to_string()),
            extra_packages: None,
            source_path: "app/src/index.ts".to_string(),
        };

        // Initial miss must not poison the cache.
        let initial = resolve_external_dependency_with_env(&ws, &query, &env, true).unwrap();
        assert!(initial.is_none());

        // Install the package and resolve again with caching enabled.
        let pkg = ws.join("app/node_modules/demo-pkg");
        fs::create_dir_all(&pkg).unwrap();
        fs::write(
            pkg.join("package.json"),
            r#"{"name":"demo-pkg","version":"1.0.0","types":"./index.d.ts"}"#,
        )
        .unwrap();
        fs::write(pkg.join("index.d.ts"), "export declare function hello(): void;\n").unwrap();

        let after_install = resolve_external_dependency_with_env(&ws, &query, &env, true)
            .unwrap()
            .expect("should resolve after installing package");
        assert_eq!(after_install.path, "app/node_modules/demo-pkg/index.d.ts");
        assert_eq!(after_install.content.origin_label.as_deref(), Some("demo-pkg@1.0.0"));
        assert_eq!(after_install.line, Some(1));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resolve_cache_invalidates_on_manifest_version_switch() {
        let root = temp_dir("cache-manifest-switch");
        let ws = root.join("workspace");
        let m2 = root.join("m2");
        let cargo_home = root.join("cargo-home");
        let mod_cache = root.join("gomodcache");

        // 1. Maven pom.xml version switch (1.0.0 -> 2.0.0)
        fs::create_dir_all(ws.join("java-app/src/main/java/com/example/app")).unwrap();
        fs::write(
            ws.join("java-app/src/main/java/com/example/app/App.java"),
            "package com.example.app;\npublic class App {}\n",
        )
        .unwrap();
        let pom_path = ws.join("java-app/pom.xml");
        let make_pom = |ver: &str| {
            format!(
                r#"<project><dependencies><dependency><groupId>com.example.dep</groupId><artifactId>demo-lib</artifactId><version>{ver}</version></dependency></dependencies></project>"#
            )
        };
        fs::write(&pom_path, make_pom("1.0.0")).unwrap();
        write_test_jar(
            &m2.join("com/example/dep/demo-lib/1.0.0/demo-lib-1.0.0-sources.jar"),
            &[(
                "com/example/dep/Service.java",
                b"package com.example.dep;\npublic class Service { /* v1 */ }\n",
            )],
        );
        write_test_jar(
            &m2.join("com/example/dep/demo-lib/2.0.0/demo-lib-2.0.0-sources.jar"),
            &[(
                "com/example/dep/Service.java",
                b"package com.example.dep;\npublic class Service { /* v2 */ }\n",
            )],
        );

        let env = EnvContext {
            m2_repo: Some(m2),
            cargo_home: Some(cargo_home.clone()),
            go_mod_cache: Some(mod_cache.clone()),
            ..Default::default()
        };

        let jvm_q = ExternalDependencyQuery {
            ecosystem: ExternalDependencyEcosystem::Jvm,
            specifier: "com/example/dep/Service".to_string(),
            symbol: Some("Service".to_string()),
            extra_packages: None,
            source_path: "java-app/src/main/java/com/example/app/App.java".to_string(),
        };
        let j1 = resolve_external_dependency_with_env(&ws, &jvm_q, &env, true)
            .unwrap()
            .expect("should resolve v1 maven dep");
        assert!(j1.path.contains("demo-lib-1.0.0-sources.jar"));

        fs::write(&pom_path, make_pom("2.0.0")).unwrap();
        let j2 = resolve_external_dependency_with_env(&ws, &jvm_q, &env, true)
            .unwrap()
            .expect("should resolve v2 maven dep after pom.xml update");
        assert!(j2.path.contains("demo-lib-2.0.0-sources.jar"));

        // 2. Cargo.lock version switch (1.0.0 -> 2.0.0)
        fs::create_dir_all(ws.join("rust-app/src")).unwrap();
        fs::write(ws.join("rust-app/src/main.rs"), "fn main() {}\n").unwrap();
        fs::write(
            ws.join("rust-app/Cargo.toml"),
            "[package]\nname = \"rust-app\"\nversion = \"0.1.0\"\n[dependencies]\ndemo_crate = \"*\"\n",
        )
        .unwrap();
        let lock_path = ws.join("rust-app/Cargo.lock");
        let make_lock = |ver: &str| {
            format!("version = 3\n\n[[package]]\nname = \"demo_crate\"\nversion = \"{ver}\"\n")
        };
        fs::write(&lock_path, make_lock("1.0.0")).unwrap();
        for ver in ["1.0.0", "2.0.0"] {
            let src = cargo_home.join(format!("registry/src/index.example/demo_crate-{ver}/src"));
            fs::create_dir_all(&src).unwrap();
            fs::write(src.join("lib.rs"), format!("pub fn api() {{ /* {ver} */ }}\n")).unwrap();
        }
        let rust_q = ExternalDependencyQuery {
            ecosystem: ExternalDependencyEcosystem::Rust,
            specifier: "demo_crate::api".to_string(),
            symbol: None,
            extra_packages: None,
            source_path: "rust-app/src/main.rs".to_string(),
        };
        let r1 = resolve_external_dependency_with_env(&ws, &rust_q, &env, true)
            .unwrap()
            .expect("should resolve v1 crate");
        assert_eq!(r1.content.origin_label.as_deref(), Some("demo_crate 1.0.0"));

        fs::write(&lock_path, make_lock("2.0.0")).unwrap();
        let r2 = resolve_external_dependency_with_env(&ws, &rust_q, &env, true)
            .unwrap()
            .expect("should resolve v2 crate after Cargo.lock update");
        assert_eq!(r2.content.origin_label.as_deref(), Some("demo_crate 2.0.0"));

        // 3. go.mod version switch (v1.0.0 -> v2.0.0)
        fs::create_dir_all(ws.join("go-app/cmd")).unwrap();
        fs::write(ws.join("go-app/cmd/main.go"), "package main\n").unwrap();
        let gomod_path = ws.join("go-app/go.mod");
        let make_gomod = |ver: &str| {
            format!("module example.com/app\n\ngo 1.22\n\nrequire example.com/demolib {ver}\n")
        };
        fs::write(&gomod_path, make_gomod("v1.0.0")).unwrap();
        for ver in ["v1.0.0", "v2.0.0"] {
            let pkg_dir = mod_cache.join(format!("example.com/demolib@{ver}/pkg"));
            fs::create_dir_all(&pkg_dir).unwrap();
            fs::write(
                pkg_dir.join("pkg.go"),
                format!("package pkg\nfunc Run() {{ /* {ver} */ }}\n"),
            )
            .unwrap();
        }
        let go_q = ExternalDependencyQuery {
            ecosystem: ExternalDependencyEcosystem::Go,
            specifier: "example.com/demolib/pkg".to_string(),
            symbol: Some("Run".to_string()),
            extra_packages: None,
            source_path: "go-app/cmd/main.go".to_string(),
        };
        let g1 = resolve_external_dependency_with_env(&ws, &go_q, &env, true)
            .unwrap()
            .expect("should resolve v1 go module");
        assert_eq!(
            g1.content.origin_label.as_deref(),
            Some("example.com/demolib@v1.0.0")
        );

        fs::write(&gomod_path, make_gomod("v2.0.0")).unwrap();
        let g2 = resolve_external_dependency_with_env(&ws, &go_q, &env, true)
            .unwrap()
            .expect("should resolve v2 go module after go.mod update");
        assert_eq!(
            g2.content.origin_label.as_deref(),
            Some("example.com/demolib@v2.0.0")
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resolve_cache_evicts_and_reresolves_when_target_disappears() {
        let root = temp_dir("cache-disappear");
        let ws = root.join("workspace");
        fs::create_dir_all(ws.join("child/src")).unwrap();
        fs::write(ws.join("child/src/app.ts"), "import 'demo-pkg';\n").unwrap();

        let child_pkg = ws.join("child/node_modules/demo-pkg");
        fs::create_dir_all(&child_pkg).unwrap();
        fs::write(
            child_pkg.join("package.json"),
            r#"{"name":"demo-pkg","version":"1.0.0","main":"./index.js"}"#,
        )
        .unwrap();
        fs::write(child_pkg.join("index.js"), "export function run() {}\n").unwrap();

        let parent_pkg = ws.join("node_modules/demo-pkg");
        fs::create_dir_all(&parent_pkg).unwrap();
        fs::write(
            parent_pkg.join("package.json"),
            r#"{"name":"demo-pkg","version":"2.0.0","types":"./index.d.ts"}"#,
        )
        .unwrap();
        fs::write(parent_pkg.join("index.d.ts"), "export declare function run(): void;\n").unwrap();

        let env = EnvContext::default();
        let query = ExternalDependencyQuery {
            ecosystem: ExternalDependencyEcosystem::Node,
            specifier: "demo-pkg".to_string(),
            symbol: Some("run".to_string()),
            extra_packages: None,
            source_path: "child/src/app.ts".to_string(),
        };

        let first = resolve_external_dependency_with_env(&ws, &query, &env, true)
            .unwrap()
            .expect("should resolve child package first");
        assert_eq!(first.path, "child/node_modules/demo-pkg/index.js");

        // Remove selected target; cache must evict and fall back to workspace package.
        fs::remove_dir_all(&child_pkg).unwrap();
        let fallback = resolve_external_dependency_with_env(&ws, &query, &env, true)
            .unwrap()
            .expect("should re-resolve to parent package after child disappears");
        assert_eq!(fallback.path, "node_modules/demo-pkg/index.d.ts");

        // Remove remaining target; must return None without caching the miss.
        fs::remove_dir_all(&parent_pkg).unwrap();
        let missing = resolve_external_dependency_with_env(&ws, &query, &env, true).unwrap();
        assert!(missing.is_none());

        // Reinstall package; next resolve must succeed immediately.
        fs::create_dir_all(&parent_pkg).unwrap();
        fs::write(
            parent_pkg.join("package.json"),
            r#"{"name":"demo-pkg","version":"3.0.0","types":"./index.d.ts"}"#,
        )
        .unwrap();
        fs::write(parent_pkg.join("index.d.ts"), "export declare function run(): void;\n").unwrap();
        let reinstalled = resolve_external_dependency_with_env(&ws, &query, &env, true)
            .unwrap()
            .expect("should resolve after reinstall");
        assert_eq!(reinstalled.content.origin_label.as_deref(), Some("demo-pkg@3.0.0"));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resolve_cache_expires_entries_after_ttl() {
        let root = temp_dir("cache-ttl");
        let file = root.join("demo.rs");
        fs::write(&file, "pub fn demo() {}\n").unwrap();
        let canon = fs::canonicalize(&file).unwrap();
        let stamp = file_stamp(&canon).unwrap();
        let now = Instant::now();

        let entry = ResolveCacheEntry {
            target: CachedTarget::File {
                canon_path: canon,
                origin_label: Some("demo 1.0.0".to_string()),
                symbol: Some("demo".to_string()),
            },
            target_stamp: stamp,
            watched_files: Vec::new(),
            cached_at: now,
        };

        assert!(entry.is_valid_at(now + RESOLVE_CACHE_TTL - Duration::from_millis(1)));
        assert!(!entry.is_valid_at(now + RESOLVE_CACHE_TTL));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resolve_recomputes_symbol_line_when_dependency_source_is_edited() {
        let root = temp_dir("cache-line-recompute");
        let ws = root.join("workspace");
        let cargo_home = root.join("cargo-home");
        fs::create_dir_all(ws.join("app/src")).unwrap();
        fs::write(ws.join("app/src/main.rs"), "fn main() {}\n").unwrap();
        fs::write(
            ws.join("app/Cargo.toml"),
            "[package]\nname = \"app\"\nversion = \"0.1.0\"\n[dependencies]\ndemo_lib = \"1.0.0\"\n",
        )
        .unwrap();
        fs::write(
            ws.join("app/Cargo.lock"),
            "version = 3\n\n[[package]]\nname = \"demo_lib\"\nversion = \"1.0.0\"\n",
        )
        .unwrap();

        let crate_src = cargo_home.join("registry/src/index.example/demo_lib-1.0.0/src");
        fs::create_dir_all(&crate_src).unwrap();
        let lib_rs = crate_src.join("lib.rs");
        fs::write(&lib_rs, "// header\npub struct Widget;\n").unwrap();

        let env = EnvContext {
            cargo_home: Some(cargo_home),
            ..Default::default()
        };
        let query = ExternalDependencyQuery {
            ecosystem: ExternalDependencyEcosystem::Rust,
            specifier: "demo_lib::Widget".to_string(),
            symbol: None,
            extra_packages: None,
            source_path: "app/src/main.rs".to_string(),
        };

        let first = resolve_external_dependency_with_env(&ws, &query, &env, true)
            .unwrap()
            .expect("should resolve crate symbol");
        assert_eq!(first.line, Some(2));

        // Insert 3 lines above `pub struct Widget;` in the same dependency source file.
        fs::write(
            &lib_rs,
            "// header\n// added 1\n// added 2\n// added 3\npub struct Widget;\n",
        )
        .unwrap();

        let second = resolve_external_dependency_with_env(&ws, &query, &env, true)
            .unwrap()
            .expect("should resolve edited crate source with updated line");
        assert_eq!(second.path, first.path);
        assert_eq!(second.line, Some(5));

        // Even materializing the same CachedTarget directly must recompute line from current content.
        let canon_ws = canonicalize_cwd(&ws).unwrap();
        let canon_lib = fs::canonicalize(&lib_rs).unwrap();
        let target = CachedTarget::File {
            canon_path: canon_lib,
            origin_label: Some("demo_lib 1.0.0".to_string()),
            symbol: Some("Widget".to_string()),
        };
        fs::write(
            &lib_rs,
            "// 1\n// 2\n// 3\n// 4\n// 5\n// 6\npub struct Widget;\n",
        )
        .unwrap();
        let materialized = materialize_cached_target(
            &canon_ws,
            Some(target),
            &ExternalDependencyEcosystem::Rust,
            None,
            &env,
        )
        .unwrap()
        .expect("should materialize cached target");
        assert_eq!(materialized.line, Some(7));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn node_resolution_preserves_nearest_package_precedence_over_parent_types() {
        let root = temp_dir("node-nearest-precedence");
        let ws = root.join("workspace");
        fs::create_dir_all(ws.join("child/src")).unwrap();
        fs::write(ws.join("child/src/app.ts"), "import 'demo-pkg';\n").unwrap();

        // Workspace root has a newer typed version and @types package.
        let ws_pkg = ws.join("node_modules/demo-pkg");
        fs::create_dir_all(&ws_pkg).unwrap();
        fs::write(
            ws_pkg.join("package.json"),
            r#"{"name":"demo-pkg","version":"2.0.0","types":"./index.d.ts"}"#,
        )
        .unwrap();
        fs::write(ws_pkg.join("index.d.ts"), "export declare function run(): void;\n").unwrap();

        let ws_types = ws.join("node_modules/@types/demo-pkg");
        fs::create_dir_all(&ws_types).unwrap();
        fs::write(
            ws_types.join("package.json"),
            r#"{"name":"@types/demo-pkg","version":"2.0.0","types":"./index.d.ts"}"#,
        )
        .unwrap();
        fs::write(ws_types.join("index.d.ts"), "export declare function run(): void;\n").unwrap();

        // Child project installs its own JS-only version of demo-pkg.
        let child_pkg = ws.join("child/node_modules/demo-pkg");
        fs::create_dir_all(&child_pkg).unwrap();
        fs::write(
            child_pkg.join("package.json"),
            r#"{"name":"demo-pkg","version":"1.0.0","main":"./index.js"}"#,
        )
        .unwrap();
        fs::write(child_pkg.join("index.js"), "export function run() { return 1; }\n").unwrap();

        let env = EnvContext::default();
        let query = ExternalDependencyQuery {
            ecosystem: ExternalDependencyEcosystem::Node,
            specifier: "demo-pkg".to_string(),
            symbol: Some("run".to_string()),
            extra_packages: None,
            source_path: "child/src/app.ts".to_string(),
        };

        // Must pick child's JS package instead of climbing to parent's typed v2.0.0 or @types.
        let child_js = resolve_external_dependency_with_env(&ws, &query, &env, true)
            .unwrap()
            .expect("should resolve nearest child JS package");
        assert_eq!(child_js.path, "child/node_modules/demo-pkg/index.js");
        assert_eq!(child_js.content.origin_label.as_deref(), Some("demo-pkg@1.0.0"));
        assert_eq!(child_js.line, Some(1));

        // Installing @types/demo-pkg at the SAME child level should be preferred over child's JS.
        let child_types = ws.join("child/node_modules/@types/demo-pkg");
        fs::create_dir_all(&child_types).unwrap();
        fs::write(
            child_types.join("package.json"),
            r#"{"name":"@types/demo-pkg","version":"1.0.0","types":"./index.d.ts"}"#,
        )
        .unwrap();
        fs::write(
            child_types.join("index.d.ts"),
            "export declare function run(): number;\n",
        )
        .unwrap();

        let child_typed = resolve_external_dependency_with_env(&ws, &query, &env, true)
            .unwrap()
            .expect("should prefer same-level @types over child JS");
        assert_eq!(child_typed.path, "child/node_modules/@types/demo-pkg/index.d.ts");
        assert_eq!(
            child_typed.content.origin_label.as_deref(),
            Some("@types/demo-pkg@1.0.0")
        );
        assert_eq!(child_typed.line, Some(1));

        let _ = fs::remove_dir_all(&root);
    }
}
