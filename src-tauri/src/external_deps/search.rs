//! Workspace-wide external dependency file & class search index.
//!
//! Indexes classes and source files from Maven/Gradle dependencies (including
//! transitive POM resolution in `~/.m2/repository` and Gradle caches), JDK
//! `src.zip`, Cargo registry crates, Go modules, Python `site-packages`, and
//! direct `node_modules` dependencies so quick-open (`Cmd+O`) can locate and
//! open external library files in both single-repo and multi-repo workspaces.

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::file_search::Search;
use crate::project_files::{
    canonicalize_cwd, find_jdk_source_zip, friendly_external_display_path,
    is_sensitive_external_path, to_posix_rel, validate_jdk_source, ProjectFileError,
    EXTERNAL_FILE_PREFIX,
};

use super::{
    collect_python_roots, extract_all_xml_blocks, extract_xml_tag, file_stamp,
    find_cargo_git_crate_src, find_cargo_registry_crate_src, go_escape_module_path,
    is_skippable_aux_jar, is_valid_maven_token, normalize_crate_name, parse_cargo_lock,
    parse_go_mod, parse_gradle_coords, parse_pom_properties, remove_xml_blocks,
    resolve_maven_props, sort_version_dirs_desc, strip_xml_comments, types_pkg_name,
    zip_scan_cd, EnvContext, ExternalDependencyEcosystem, FileStamp, MavenCoord,
    MAX_WATCHED_FILES,
};

const MAX_EXTERNAL_SEARCH_RESULTS: usize = 60;
const MAX_CACHED_INDEXES: usize = 3;
const EXTERNAL_INDEX_TTL: Duration = Duration::from_secs(60);
const INDEX_BUILD_BUDGET: Duration = Duration::from_secs(4);

const MAX_MANIFEST_SCAN_DEPTH: usize = 4;
const MAX_MANIFEST_SCAN_DIRS: usize = 500;
const MAX_WORKSPACE_POMS: usize = 128;
const MAX_POM_PARENT_HOPS: usize = 6;
const MAX_BOM_IMPORTS: usize = 32;
const MAX_TRANSITIVE_DEPTH: u8 = 6;

const MAX_INDEXED_JARS: usize = 600;
const MAX_ENTRIES_PER_JAR: usize = 8_000;
const MAX_JDK_ENTRIES: usize = 12_000;
const MAX_TOTAL_EXTERNAL_ENTRIES: usize = 120_000;

const MAX_RUST_CRATES: usize = 200;
const MAX_GO_MODULES: usize = 150;
const MAX_NODE_PACKAGES: usize = 200;
const MAX_FILES_PER_NODE_PKG: usize = 120;
const MAX_NON_JVM_FILES_PER_ECOSYSTEM: usize = 8_000;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExternalDependencyEntry {
    pub name: String,
    pub path: String,
    pub display_path: String,
    pub origin: String,
    pub ecosystem: ExternalDependencyEcosystem,
    pub is_decompiled: bool,
}

#[derive(Debug, Clone)]
enum OriginPathKind {
    /// `jar:<canon_jar_posix>!<entry_path>`
    Jar(String),
    /// `jdk:/<entry_path>`
    Jdk,
    /// Workspace-relative or `external:` file path stored directly per entry.
    File,
}

#[derive(Debug, Clone)]
struct IndexedOrigin {
    label: String,
    kind: OriginPathKind,
    ecosystem: ExternalDependencyEcosystem,
}

#[derive(Debug, Clone)]
struct IndexedExternalEntry {
    origin_idx: u32,
    /// Filename (e.g. `WidgetParam.class`, `WidgetParam.java`, `mod.rs`).
    name: String,
    name_lower: String,
    /// Filename stem without extension (e.g. `WidgetParam`).
    stem: String,
    stem_lower: String,
    /// For JAR/JDK: archive entry path (`com/example/WidgetParam.class`).
    /// For File: full openable path (`external:/...` or workspace-relative `node_modules/...`).
    open_target: String,
    /// Human-readable relative/package path (`com/example/WidgetParam.class`, `serde/de/mod.rs`).
    display_path: String,
    display_path_lower: String,
    /// 0 = direct dep, 1 = transitive dep, 2 = JDK / stdlib.
    priority: u8,
    is_decompiled: bool,
}

#[derive(Debug)]
struct ExternalDepIndex {
    origins: Vec<IndexedOrigin>,
    entries: Vec<IndexedExternalEntry>,
    watched_files: Vec<(PathBuf, Option<FileStamp>)>,
    built_at: Instant,
}

impl ExternalDepIndex {
    fn is_valid_at(&self, now: Instant) -> bool {
        if now.saturating_duration_since(self.built_at) >= EXTERNAL_INDEX_TTL {
            return false;
        }
        self.watched_files
            .iter()
            .all(|(path, expected)| file_stamp(path) == *expected)
    }

    fn materialize(&self, entry: &IndexedExternalEntry) -> ExternalDependencyEntry {
        let origin = &self.origins[entry.origin_idx as usize];
        let path = match &origin.kind {
            OriginPathKind::Jar(jar_posix) => format!("jar:{jar_posix}!{}", entry.open_target),
            OriginPathKind::Jdk => format!("jdk:/{}", entry.open_target),
            OriginPathKind::File => entry.open_target.clone(),
        };
        ExternalDependencyEntry {
            name: entry.name.clone(),
            path,
            display_path: entry.display_path.clone(),
            origin: origin.label.clone(),
            ecosystem: origin.ecosystem.clone(),
            is_decompiled: entry.is_decompiled,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct IndexCacheKey {
    cwd: PathBuf,
    env: EnvContext,
}

#[derive(Debug, Default)]
struct ExternalIndexCache {
    entries: VecDeque<(IndexCacheKey, Arc<ExternalDepIndex>)>,
}

impl ExternalIndexCache {
    fn get(&mut self, key: &IndexCacheKey) -> Option<Arc<ExternalDepIndex>> {
        let idx = self.entries.iter().position(|(k, _)| k == key)?;
        let item = self.entries.remove(idx)?;
        if item.1.is_valid_at(Instant::now()) {
            let cloned = Arc::clone(&item.1);
            self.entries.push_back(item);
            Some(cloned)
        } else {
            None
        }
    }

    fn insert(&mut self, key: IndexCacheKey, index: Arc<ExternalDepIndex>) {
        if let Some(idx) = self.entries.iter().position(|(k, _)| k == &key) {
            self.entries.remove(idx);
        }
        while self.entries.len() >= MAX_CACHED_INDEXES {
            self.entries.pop_front();
        }
        self.entries.push_back((key, index));
    }
}

fn external_index_cache() -> &'static Mutex<ExternalIndexCache> {
    static CACHE: OnceLock<Mutex<ExternalIndexCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(ExternalIndexCache::default()))
}

// ---------------------------------------------------------------------------
// Public Entry Point
// ---------------------------------------------------------------------------

pub fn search_external_dependencies(
    search: &Search,
    cwd: &Path,
    query: &str,
) -> Result<Vec<ExternalDependencyEntry>, ProjectFileError> {
    let env = EnvContext::from_process_env();
    search_with_context(cwd, query, &env, true, search)
}

#[cfg(test)]
fn search_external_dependencies_with_env(
    cwd: &Path,
    query: &str,
    env: &EnvContext,
    use_cache: bool,
) -> Result<Vec<ExternalDependencyEntry>, ProjectFileError> {
    search_with_context(cwd, query, env, use_cache, &Search::default())
}

fn search_with_context(
    cwd: &Path,
    query: &str,
    env: &EnvContext,
    use_cache: bool,
    search: &Search,
) -> Result<Vec<ExternalDependencyEntry>, ProjectFileError> {
    let canon_cwd = canonicalize_cwd(cwd)?;
    let trimmed = query.trim();
    if trimmed.is_empty() || trimmed.len() > 256 || trimmed.contains('\0') {
        return Ok(Vec::new());
    }

    let cache_key = IndexCacheKey {
        cwd: canon_cwd.clone(),
        env: env.clone(),
    };

    let index = if use_cache {
        let cached = external_index_cache()
            .lock()
            .ok()
            .and_then(|mut cache| cache.get(&cache_key));
        if let Some(hit) = cached {
            hit
        } else {
            let built = Arc::new(build_external_dep_index(&canon_cwd, env, search));
            if search.cancelled() {
                return Ok(Vec::new());
            }
            if let Ok(mut cache) = external_index_cache().lock() {
                cache.insert(cache_key, Arc::clone(&built));
            }
            built
        }
    } else {
        Arc::new(build_external_dep_index(&canon_cwd, env, search))
    };

    Ok(query_external_index(&index, trimmed, search))
}

// ---------------------------------------------------------------------------
// Query Matching & CamelCase Subsequence Matcher
// ---------------------------------------------------------------------------

fn strip_known_ext(name: &str) -> &str {
    for suffix in [
        ".d.ts", ".d.mts", ".d.cts", ".java", ".class", ".kt", ".kts", ".scala", ".groovy", ".rs",
        ".go", ".py", ".pyi", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs",
    ] {
        if let Some(stem) = name.strip_suffix(suffix) {
            if !stem.is_empty() {
                return stem;
            }
        }
    }
    match name.rsplit_once('.') {
        Some((stem, _)) if !stem.is_empty() => stem,
        _ => name,
    }
}

fn is_camel_word_start(bytes: &[u8], i: usize) -> bool {
    if i == 0 {
        return true;
    }
    let b = bytes[i];
    let prev = bytes[i - 1];
    if matches!(prev, b'_' | b'-' | b'$' | b'.' | b'/') {
        return true;
    }
    if b.is_ascii_uppercase() && prev.is_ascii_lowercase() {
        return true;
    }
    // `HTMLParser` -> `P` starts a new word because `P` is uppercase followed by lowercase `a`.
    if b.is_ascii_uppercase()
        && prev.is_ascii_uppercase()
        && bytes.get(i + 1).is_some_and(u8::is_ascii_lowercase)
    {
        return true;
    }
    false
}

/// IDE-style CamelCase / word-boundary matcher (e.g. `TPDTO` -> `TaskPayloadDTO`,
/// `NPE` -> `NullPointerException`, `TaskPay` -> `TaskPayloadDTO`).
pub(crate) fn matches_camel_case(target: &str, query: &str) -> bool {
    if query.len() < 2 || query.len() > target.len() || target.len() > 160 {
        return false;
    }
    if !query.is_ascii() || !target.is_ascii() {
        return false;
    }
    let t = target.as_bytes();
    let q = query.as_bytes();
    if q.iter().any(|b| !b.is_ascii_alphanumeric() && *b != b'_' && *b != b'$') {
        return false;
    }

    // DP state: reachable target indices after matching q[0..=qi], tracking whether
    // each state is at index `ti`. Using a small bitset / bool vec (target <= 160).
    let n = t.len();
    let mut cur = vec![false; n];
    let first_q = q[0].to_ascii_lowercase();
    let mut any = false;
    for i in 0..n {
        if is_camel_word_start(t, i) && t[i].to_ascii_lowercase() == first_q {
            cur[i] = true;
            any = true;
        }
    }
    if !any {
        return false;
    }

    for &qb in &q[1..] {
        let ql = qb.to_ascii_lowercase();
        let mut next = vec![false; n];
        let mut next_any = false;
        let mut seen_prev = false;
        for j in 0..n {
            if j > 0 && cur[j - 1] {
                seen_prev = true;
                // Continue directly at the immediately following character.
                if t[j].to_ascii_lowercase() == ql {
                    next[j] = true;
                    next_any = true;
                }
            }
            if seen_prev && !next[j] && t[j].to_ascii_lowercase() == ql {
                // Jump forward to a later word-start boundary, or an uppercase letter
                // inside an acronym (e.g. `DTO` in `TaskPayloadDTO`).
                if is_camel_word_start(t, j) || t[j].is_ascii_uppercase() {
                    next[j] = true;
                    next_any = true;
                }
            }
        }
        if !next_any {
            return false;
        }
        cur = next;
    }
    true
}

fn match_entry_tier(
    entry: &IndexedExternalEntry,
    q_raw: &str,
    q_lower: &str,
    q_stem: &str,
    q_slash: &str,
    allow_camel: bool,
) -> Option<u8> {
    if entry.stem_lower == q_lower
        || entry.name_lower == q_lower
        || (!q_stem.is_empty() && entry.stem_lower == q_stem)
    {
        return Some(0);
    }
    if entry.stem_lower.starts_with(q_lower)
        || entry.name_lower.starts_with(q_lower)
        || (!q_stem.is_empty() && entry.stem_lower.starts_with(q_stem))
    {
        return Some(1);
    }
    if entry.stem_lower.contains(q_lower) || entry.name_lower.contains(q_lower) {
        return Some(2);
    }
    if allow_camel && matches_camel_case(&entry.stem, q_raw) {
        return Some(3);
    }
    if entry.display_path_lower.contains(q_lower)
        || (q_slash != q_lower && entry.display_path_lower.contains(q_slash))
    {
        return Some(4);
    }
    None
}

fn query_external_index(index: &ExternalDepIndex, query: &str, search: &Search) -> Vec<ExternalDependencyEntry> {
    let q_lower = query.to_lowercase();
    let stripped_ext = strip_known_ext(&q_lower);
    let q_stem = if stripped_ext != q_lower {
        stripped_ext
    } else {
        ""
    };
    let q_slash = if q_lower.contains('.') && !q_lower.contains('/') {
        let base = if !q_stem.is_empty() {
            q_stem
        } else {
            q_lower.as_str()
        };
        base.replace('.', "/")
    } else {
        q_lower.clone()
    };
    let allow_camel = query.len() >= 2
        && query.is_ascii()
        && !query.contains('/')
        && !query.contains('\\')
        && !query.contains('.');

    let mut ranked: Vec<(u8, u8, bool, usize, usize)> = Vec::new();
    for (idx, entry) in index.entries.iter().enumerate() {
        if search.cancelled() {
            return Vec::new();
        }
        if let Some(tier) =
            match_entry_tier(entry, query, &q_lower, q_stem, &q_slash, allow_camel)
        {
            ranked.push((tier, entry.priority, entry.is_decompiled, entry.name.len(), idx));
        }
    }

    ranked.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| a.1.cmp(&b.1))
            .then_with(|| a.2.cmp(&b.2))
            .then_with(|| a.3.cmp(&b.3))
            .then_with(|| {
                index.entries[a.4]
                    .display_path_lower
                    .cmp(&index.entries[b.4].display_path_lower)
            })
            .then_with(|| {
                let oa = &index.origins[index.entries[a.4].origin_idx as usize].label;
                let ob = &index.origins[index.entries[b.4].origin_idx as usize].label;
                oa.cmp(ob)
            })
    });
    ranked.truncate(MAX_EXTERNAL_SEARCH_RESULTS);

    ranked
        .into_iter()
        .map(|(_, _, _, _, idx)| index.materialize(&index.entries[idx]))
        .collect()
}

// ---------------------------------------------------------------------------
// Index Builder (Workspace Manifest Discovery + Per-Ecosystem Indexing)
// ---------------------------------------------------------------------------

struct IndexBuilder<'a> {
    search: &'a Search,
    canon_cwd: &'a Path,
    env: &'a EnvContext,
    started_at: Instant,
    origins: Vec<IndexedOrigin>,
    entries: Vec<IndexedExternalEntry>,
    watched_files: Vec<(PathBuf, Option<FileStamp>)>,
    watched_seen: HashSet<PathBuf>,
    allowed_jar_roots: Vec<PathBuf>,
}

impl<'a> IndexBuilder<'a> {
    fn new(canon_cwd: &'a Path, env: &'a EnvContext, search: &'a Search) -> Self {
        let mut allowed_jar_roots = vec![canon_cwd.to_path_buf()];
        if let Some(m2) = env.maven_repo_root() {
            if let Ok(c) = fs::canonicalize(&m2) {
                allowed_jar_roots.push(c);
            }
        }
        if let Some(gradle) = env.gradle_cache_root() {
            if let Ok(c) = fs::canonicalize(&gradle) {
                allowed_jar_roots.push(c);
            }
        }
        if let Some(jdk) = env.jdk_home() {
            if let Ok(c) = fs::canonicalize(&jdk) {
                allowed_jar_roots.push(c.clone());
                if let Some(parent) = c.parent() {
                    allowed_jar_roots.push(parent.to_path_buf());
                }
            }
        }
        Self {
            search,
            canon_cwd,
            env,
            started_at: Instant::now(),
            origins: Vec::new(),
            entries: Vec::new(),
            watched_files: Vec::new(),
            watched_seen: HashSet::new(),
            allowed_jar_roots,
        }
    }

    fn budget_exhausted(&self) -> bool {
        self.search.cancelled()
            || self.entries.len() >= MAX_TOTAL_EXTERNAL_ENTRIES
            || self.started_at.elapsed() >= INDEX_BUILD_BUDGET
    }

    fn watch_file(&mut self, path: PathBuf) {
        if self.watched_files.len() >= MAX_WATCHED_FILES || !self.watched_seen.insert(path.clone())
        {
            return;
        }
        let stamp = file_stamp(&path);
        self.watched_files.push((path, stamp));
    }

    fn push_origin(
        &mut self,
        label: String,
        kind: OriginPathKind,
        ecosystem: ExternalDependencyEcosystem,
    ) -> u32 {
        let idx = self.origins.len() as u32;
        self.origins.push(IndexedOrigin {
            label,
            kind,
            ecosystem,
        });
        idx
    }

    fn push_entry(
        &mut self,
        origin_idx: u32,
        name: String,
        open_target: String,
        display_path: String,
        priority: u8,
        is_decompiled: bool,
    ) {
        if self.entries.len() >= MAX_TOTAL_EXTERNAL_ENTRIES {
            return;
        }
        let stem = strip_known_ext(&name).to_string();
        let name_lower = name.to_lowercase();
        let stem_lower = stem.to_lowercase();
        let display_path_lower = display_path.to_lowercase();
        self.entries.push(IndexedExternalEntry {
            origin_idx,
            name,
            name_lower,
            stem,
            stem_lower,
            open_target,
            display_path,
            display_path_lower,
            priority,
            is_decompiled,
        });
    }

    fn is_allowed_jar(&self, canon_jar: &Path) -> bool {
        self.allowed_jar_roots
            .iter()
            .any(|root| canon_jar.starts_with(root))
    }

    fn into_index(self) -> ExternalDepIndex {
        ExternalDepIndex {
            origins: self.origins,
            entries: self.entries,
            watched_files: self.watched_files,
            built_at: Instant::now(),
        }
    }
}

fn is_skipped_manifest_walk_dir(name: &str) -> bool {
    name.is_empty()
        || name.starts_with('.')
        || matches!(
            name,
            "node_modules"
                | "target"
                | "dist"
                | "build"
                | "out"
                | "vendor"
                | "venv"
                | "env"
                | "__pycache__"
                | "src"
                | "test"
                | "tests"
                | "resources"
                | "assets"
                | "public"
                | "static"
                | "docs"
        )
}

fn discover_workspace_manifest_dirs(canon_cwd: &Path, search: &Search) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut seen = HashSet::new();
    let mut queue: VecDeque<(PathBuf, usize)> = VecDeque::new();
    seen.insert(canon_cwd.to_path_buf());
    dirs.push(canon_cwd.to_path_buf());
    queue.push_back((canon_cwd.to_path_buf(), 0));

    while let Some((dir, depth)) = queue.pop_front() {
        if search.cancelled() {
            break;
        }
        if dirs.len() >= MAX_MANIFEST_SCAN_DIRS || depth >= MAX_MANIFEST_SCAN_DEPTH {
            continue;
        }
        let Ok(rd) = fs::read_dir(&dir) else {
            continue;
        };
        let mut children: Vec<PathBuf> = rd
            .flatten()
            .filter(|entry| {
                entry.file_type().is_ok_and(|ft| ft.is_dir())
                    && !is_skipped_manifest_walk_dir(&entry.file_name().to_string_lossy())
            })
            .map(|entry| entry.path())
            .collect();
        children.sort();
        for child in children {
            if dirs.len() >= MAX_MANIFEST_SCAN_DIRS {
                break;
            }
            if seen.insert(child.clone()) {
                dirs.push(child.clone());
                queue.push_back((child, depth + 1));
            }
        }
    }

    // Follow explicit Maven `<modules>` declarations (can exceed depth 4 in nested multi-repo projects).
    let mut pom_queue: VecDeque<PathBuf> = dirs
        .iter()
        .map(|d| d.join("pom.xml"))
        .filter(|p| p.is_file())
        .collect();
    let mut visited_poms: HashSet<PathBuf> = pom_queue.iter().cloned().collect();

    while let Some(pom_path) = pom_queue.pop_front() {
        if dirs.len() >= MAX_MANIFEST_SCAN_DIRS || visited_poms.len() >= MAX_WORKSPACE_POMS {
            break;
        }
        let Ok(raw) = fs::read_to_string(&pom_path) else {
            continue;
        };
        let clean = strip_xml_comments(&raw);
        let Some(base_dir) = pom_path.parent() else {
            continue;
        };
        for modules_block in extract_all_xml_blocks(&clean, "modules") {
            for mod_rel in extract_all_xml_blocks(modules_block, "module") {
                let rel = mod_rel.trim();
                if rel.is_empty() || rel.contains('\0') {
                    continue;
                }
                let candidate = base_dir.join(rel);
                if let Ok(canon) = fs::canonicalize(&candidate) {
                    if canon.starts_with(canon_cwd) && canon.is_dir() {
                        if seen.insert(canon.clone()) && dirs.len() < MAX_MANIFEST_SCAN_DIRS {
                            dirs.push(canon.clone());
                        }
                        let child_pom = canon.join("pom.xml");
                        if child_pom.is_file() && visited_poms.insert(child_pom.clone()) {
                            pom_queue.push_back(child_pom);
                        }
                    }
                }
            }
        }
    }

    dirs
}

fn build_external_dep_index(canon_cwd: &Path, env: &EnvContext, search: &Search) -> ExternalDepIndex {
    let mut builder = IndexBuilder::new(canon_cwd, env, search);
    let manifest_dirs = discover_workspace_manifest_dirs(canon_cwd, search);

    index_jvm_dependencies(&mut builder, &manifest_dirs);
    if !builder.budget_exhausted() {
        index_rust_dependencies(&mut builder, &manifest_dirs);
    }
    if !builder.budget_exhausted() {
        index_go_dependencies(&mut builder, &manifest_dirs);
    }
    if !builder.budget_exhausted() {
        index_python_dependencies(&mut builder, &manifest_dirs);
    }
    if !builder.budget_exhausted() {
        index_node_dependencies(&mut builder, &manifest_dirs);
    }

    builder.into_index()
}

// ---------------------------------------------------------------------------
// 1. JVM (Maven + Gradle + Workspace Libs + JDK src.zip)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct RawPomDep {
    group_id: String,
    artifact_id: String,
    version: Option<String>,
    scope: Option<String>,
    dep_type: Option<String>,
    optional: bool,
}

#[derive(Debug, Clone)]
struct PomParentRef {
    group_id: String,
    artifact_id: String,
    version: Option<String>,
    relative_path: Option<String>,
}

#[derive(Debug, Clone)]
struct ParsedPomFile {
    group_id: Option<String>,
    artifact_id: Option<String>,
    version: Option<String>,
    parent: Option<PomParentRef>,
    props: HashMap<String, String>,
    managed_deps: Vec<RawPomDep>,
    deps: Vec<RawPomDep>,
}

#[derive(Debug, Clone)]
struct EvaluatedPom {
    group_id: Option<String>,
    artifact_id: Option<String>,
    props: HashMap<String, String>,
    managed_versions: HashMap<(String, String), String>,
    deps: Vec<(MavenCoord, bool /* is_test */, bool /* is_optional */)>,
}

fn parse_raw_pom_deps(block: &str) -> Vec<RawPomDep> {
    let mut out = Vec::new();
    for dep in extract_all_xml_blocks(block, "dependency") {
        let clean_dep = remove_xml_blocks(dep, "exclusions");
        let Some(g) = extract_xml_tag(&clean_dep, "groupId") else {
            continue;
        };
        let Some(a) = extract_xml_tag(&clean_dep, "artifactId") else {
            continue;
        };
        let version = extract_xml_tag(&clean_dep, "version").map(String::from);
        let scope = extract_xml_tag(&clean_dep, "scope").map(|s| s.trim().to_ascii_lowercase());
        let dep_type = extract_xml_tag(&clean_dep, "type").map(|s| s.trim().to_ascii_lowercase());
        let optional = extract_xml_tag(&clean_dep, "optional")
            .is_some_and(|v| v.trim().eq_ignore_ascii_case("true"));
        out.push(RawPomDep {
            group_id: g.trim().to_string(),
            artifact_id: a.trim().to_string(),
            version,
            scope,
            dep_type,
            optional,
        });
    }
    out
}

fn parse_pom_file(path: &Path) -> Option<ParsedPomFile> {
    let raw = fs::read_to_string(path).ok()?;
    let clean = strip_xml_comments(&raw);

    let parent = extract_xml_tag(&clean, "parent").and_then(|parent_block| {
        let g = extract_xml_tag(parent_block, "groupId")?.trim().to_string();
        let a = extract_xml_tag(parent_block, "artifactId")?.trim().to_string();
        let v = extract_xml_tag(parent_block, "version").map(|s| s.trim().to_string());
        let rel = extract_xml_tag(parent_block, "relativePath").map(|s| s.trim().to_string());
        Some(PomParentRef {
            group_id: g,
            artifact_id: a,
            version: v,
            relative_path: rel,
        })
    });

    let mut props = HashMap::new();
    parse_pom_properties(&clean, &mut props);
    if let Some(g) = props.get("project.groupId").cloned() {
        props.entry("pom.groupId".to_string()).or_insert(g);
    }
    if let Some(v) = props.get("project.version").cloned() {
        props.entry("pom.version".to_string()).or_insert(v);
    }

    let without_sections = remove_xml_blocks(
        &remove_xml_blocks(
            &remove_xml_blocks(&clean, "dependencies"),
            "dependencyManagement",
        ),
        "parent",
    );
    let artifact_id = extract_xml_tag(&without_sections, "artifactId").map(|s| s.trim().to_string());
    if let Some(ref a) = artifact_id {
        props.insert("project.artifactId".to_string(), a.clone());
        props.insert("pom.artifactId".to_string(), a.clone());
    }
    let group_id = props.get("project.groupId").cloned();
    let version = props.get("project.version").cloned();

    let mut managed_deps = Vec::new();
    for dm in extract_all_xml_blocks(&clean, "dependencyManagement") {
        managed_deps.extend(parse_raw_pom_deps(dm));
    }

    let without_dm = remove_xml_blocks(&clean, "dependencyManagement");
    let mut deps = Vec::new();
    for deps_block in extract_all_xml_blocks(&without_dm, "dependencies") {
        deps.extend(parse_raw_pom_deps(deps_block));
    }

    Some(ParsedPomFile {
        group_id,
        artifact_id,
        version,
        parent,
        props,
        managed_deps,
        deps,
    })
}

struct ArtifactFiles {
    version: String,
    sources_jar: Option<PathBuf>,
    class_jar: Option<PathBuf>,
    pom_file: Option<PathBuf>,
}

fn find_maven_version_files(
    ver_dir: &Path,
    artifact_id: &str,
    version: &str,
) -> Option<ArtifactFiles> {
    if !ver_dir.is_dir() {
        return None;
    }
    let exact_sources = ver_dir.join(format!("{artifact_id}-{version}-sources.jar"));
    let exact_class = ver_dir.join(format!("{artifact_id}-{version}.jar"));
    let exact_pom = ver_dir.join(format!("{artifact_id}-{version}.pom"));

    let mut sources_jar = exact_sources.is_file().then_some(exact_sources);
    let mut class_jar = exact_class.is_file().then_some(exact_class);
    let mut pom_file = exact_pom.is_file().then_some(exact_pom);

    // Fallback scan for timestamped SNAPSHOTs (e.g. `demo-1.0-20260101.123456-1.jar`).
    if sources_jar.is_none() || class_jar.is_none() || pom_file.is_none() {
        let prefix = format!("{artifact_id}-");
        if let Ok(rd) = fs::read_dir(ver_dir) {
            let mut fallback_sources: Vec<PathBuf> = Vec::new();
            let mut fallback_classes: Vec<PathBuf> = Vec::new();
            let mut fallback_poms: Vec<PathBuf> = Vec::new();
            for entry in rd.flatten() {
                if !entry.file_type().is_ok_and(|t| t.is_file()) {
                    continue;
                }
                let name = entry.file_name().to_string_lossy().into_owned();
                if !name.starts_with(&prefix) {
                    continue;
                }
                if name.ends_with(".pom") {
                    fallback_poms.push(entry.path());
                } else if name.ends_with(".jar") && !is_skippable_aux_jar(&name) {
                    if name.ends_with("-sources.jar") {
                        fallback_sources.push(entry.path());
                    } else {
                        fallback_classes.push(entry.path());
                    }
                }
            }
            if sources_jar.is_none() {
                fallback_sources.sort();
                sources_jar = fallback_sources.pop();
            }
            if class_jar.is_none() {
                fallback_classes.sort();
                class_jar = fallback_classes.pop();
            }
            if pom_file.is_none() {
                fallback_poms.sort();
                pom_file = fallback_poms.pop();
            }
        }
    }

    if sources_jar.is_none() && class_jar.is_none() && pom_file.is_none() {
        return None;
    }
    Some(ArtifactFiles {
        version: version.to_string(),
        sources_jar,
        class_jar,
        pom_file,
    })
}

fn find_gradle_version_files(ver_dir: &Path, version: &str) -> Option<ArtifactFiles> {
    if !ver_dir.is_dir() {
        return None;
    }
    let Ok(hash_dirs) = fs::read_dir(ver_dir) else {
        return None;
    };
    let mut sources_jar = None;
    let mut class_jar = None;
    let mut pom_file = None;

    for hash_entry in hash_dirs.flatten() {
        if !hash_entry.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        let Ok(files) = fs::read_dir(hash_entry.path()) else {
            continue;
        };
        for file_entry in files.flatten() {
            if !file_entry.file_type().is_ok_and(|t| t.is_file()) {
                continue;
            }
            let name = file_entry.file_name().to_string_lossy().into_owned();
            if name.ends_with(".pom") && pom_file.is_none() {
                pom_file = Some(file_entry.path());
            } else if name.ends_with(".jar") && !is_skippable_aux_jar(&name) {
                if name.ends_with("-sources.jar") {
                    if sources_jar.is_none() {
                        sources_jar = Some(file_entry.path());
                    }
                } else if class_jar.is_none() {
                    class_jar = Some(file_entry.path());
                }
            }
        }
    }

    if sources_jar.is_none() && class_jar.is_none() && pom_file.is_none() {
        return None;
    }
    Some(ArtifactFiles {
        version: version.to_string(),
        sources_jar,
        class_jar,
        pom_file,
    })
}

fn locate_jvm_artifact(
    coord: &MavenCoord,
    m2_root: Option<&Path>,
    gradle_root: Option<&Path>,
) -> Option<ArtifactFiles> {
    if let Some(m2) = m2_root {
        let artifact_dir = m2
            .join(coord.group_id.replace('.', "/"))
            .join(&coord.artifact_id);
        if artifact_dir.is_dir() {
            if let Some(ver) = coord.version.as_deref() {
                if let Some(found) =
                    find_maven_version_files(&artifact_dir.join(ver), &coord.artifact_id, ver)
                {
                    return Some(found);
                }
            }
            if let Ok(rd) = fs::read_dir(&artifact_dir) {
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
                    if let Some(found) =
                        find_maven_version_files(&ver_dir, &coord.artifact_id, ver_name)
                    {
                        return Some(found);
                    }
                }
            }
        }
    }

    if let Some(gradle) = gradle_root {
        let artifact_dir = gradle.join(&coord.group_id).join(&coord.artifact_id);
        if artifact_dir.is_dir() {
            if let Some(ver) = coord.version.as_deref() {
                if let Some(found) = find_gradle_version_files(&artifact_dir.join(ver), ver) {
                    return Some(found);
                }
            }
            if let Ok(rd) = fs::read_dir(&artifact_dir) {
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
                    if let Some(found) = find_gradle_version_files(&ver_dir, ver_name) {
                        return Some(found);
                    }
                }
            }
        }
    }

    None
}

struct PomEvalContext<'a> {
    canon_cwd: &'a Path,
    m2_root: Option<&'a Path>,
    gradle_root: Option<&'a Path>,
    cache: HashMap<PathBuf, Option<Arc<EvaluatedPom>>>,
    bom_budget: usize,
}

impl<'a> PomEvalContext<'a> {
    fn new(canon_cwd: &'a Path, m2_root: Option<&'a Path>, gradle_root: Option<&'a Path>) -> Self {
        Self {
            canon_cwd,
            m2_root,
            gradle_root,
            cache: HashMap::new(),
            bom_budget: MAX_BOM_IMPORTS,
        }
    }

    fn locate_parent_pom(&self, child_pom: &Path, parent: &PomParentRef) -> Option<PathBuf> {
        // 1. Local relativePath (default `../pom.xml`) when child is inside workspace.
        if child_pom.starts_with(self.canon_cwd) {
            let rel = parent
                .relative_path
                .as_deref()
                .unwrap_or("../pom.xml")
                .trim();
            if !rel.is_empty() {
                if let Some(base) = child_pom.parent() {
                    let candidate = base.join(rel);
                    let candidate = if candidate.is_dir() {
                        candidate.join("pom.xml")
                    } else {
                        candidate
                    };
                    if let Ok(canon) = fs::canonicalize(&candidate) {
                        if canon.starts_with(self.canon_cwd) && canon.is_file() && canon != child_pom
                        {
                            let matches_parent = parse_pom_file(&canon)
                                .and_then(|p| p.artifact_id)
                                .is_some_and(|aid| aid == parent.artifact_id);
                            if matches_parent {
                                return Some(canon);
                            }
                        }
                    }
                }
            }
        }

        // 2. External parent POM in Maven `.m2` or Gradle cache.
        if is_valid_maven_token(&parent.group_id) && is_valid_maven_token(&parent.artifact_id) {
            let coord = MavenCoord {
                group_id: parent.group_id.clone(),
                artifact_id: parent.artifact_id.clone(),
                version: parent
                    .version
                    .as_deref()
                    .filter(|v| is_valid_maven_token(v))
                    .map(String::from),
            };
            if let Some(files) = locate_jvm_artifact(&coord, self.m2_root, self.gradle_root) {
                if let Some(pom) = files.pom_file {
                    if let Ok(canon) = fs::canonicalize(&pom) {
                        if canon != child_pom {
                            return Some(canon);
                        }
                    }
                }
            }
        }
        None
    }

    fn evaluate(
        &mut self,
        pom_path: &Path,
        depth: usize,
        visiting: &mut HashSet<PathBuf>,
    ) -> Option<Arc<EvaluatedPom>> {
        if depth > MAX_POM_PARENT_HOPS {
            return None;
        }
        let canon = fs::canonicalize(pom_path).ok()?;
        if let Some(cached) = self.cache.get(&canon) {
            return cached.clone();
        }
        if !visiting.insert(canon.clone()) {
            return None;
        }

        let parsed = match parse_pom_file(&canon) {
            Some(p) => p,
            None => {
                visiting.remove(&canon);
                self.cache.insert(canon, None);
                return None;
            }
        };

        let parent_eval = parsed
            .parent
            .as_ref()
            .and_then(|pref| self.locate_parent_pom(&canon, pref))
            .and_then(|parent_path| self.evaluate(&parent_path, depth + 1, visiting));

        let mut props: HashMap<String, String> = HashMap::new();
        let mut managed_versions: HashMap<(String, String), String> = HashMap::new();

        if let Some(ref pe) = parent_eval {
            props.extend(pe.props.iter().map(|(k, v)| (k.clone(), v.clone())));
            managed_versions.extend(
                pe.managed_versions
                    .iter()
                    .map(|(k, v)| (k.clone(), v.clone())),
            );
        }

        // Child properties override inherited parent properties.
        for (k, v) in &parsed.props {
            props.insert(k.clone(), v.clone());
        }
        if let Some(ref g) = parsed.group_id {
            let resolved = resolve_maven_props(g, &props);
            props.insert("project.groupId".to_string(), resolved.clone());
            props.insert("pom.groupId".to_string(), resolved);
        }
        if let Some(ref v) = parsed.version {
            let resolved = resolve_maven_props(v, &props);
            props.insert("project.version".to_string(), resolved.clone());
            props.insert("pom.version".to_string(), resolved);
        }

        // Load BOM imports declared in this POM's `<dependencyManagement>` (lowest precedence vs explicit managed entries).
        let mut bom_versions: HashMap<(String, String), String> = HashMap::new();
        let mut explicit_managed: Vec<((String, String), String)> = Vec::new();
        for mdep in &parsed.managed_deps {
            let g = resolve_maven_props(&mdep.group_id, &props);
            let a = resolve_maven_props(&mdep.artifact_id, &props);
            if !is_valid_maven_token(&g) || !is_valid_maven_token(&a) {
                continue;
            }
            let v = mdep
                .version
                .as_deref()
                .map(|raw| resolve_maven_props(raw, &props))
                .filter(|v| is_valid_maven_token(v));
            let is_bom = mdep.scope.as_deref() == Some("import")
                && mdep.dep_type.as_deref() == Some("pom");
            if is_bom {
                if self.bom_budget > 0 {
                    self.bom_budget -= 1;
                    let bom_coord = MavenCoord {
                        group_id: g,
                        artifact_id: a,
                        version: v,
                    };
                    if let Some(files) =
                        locate_jvm_artifact(&bom_coord, self.m2_root, self.gradle_root)
                    {
                        if let Some(bom_pom) = files.pom_file {
                            if let Some(bom_eval) = self.evaluate(&bom_pom, depth + 1, visiting) {
                                for (bk, bv) in &bom_eval.managed_versions {
                                    bom_versions.entry(bk.clone()).or_insert_with(|| bv.clone());
                                }
                            }
                        }
                    }
                }
            } else if let Some(ver) = v {
                explicit_managed.push(((g, a), ver));
            }
        }
        for (bk, bv) in bom_versions {
            managed_versions.entry(bk).or_insert(bv);
        }
        for (mk, mv) in explicit_managed {
            managed_versions.insert(mk, mv);
        }

        let mut deps = Vec::new();
        for dep in &parsed.deps {
            let g = resolve_maven_props(&dep.group_id, &props);
            let a = resolve_maven_props(&dep.artifact_id, &props);
            if !is_valid_maven_token(&g) || !is_valid_maven_token(&a) {
                continue;
            }
            let version = dep
                .version
                .as_deref()
                .map(|raw| resolve_maven_props(raw, &props))
                .filter(|v| is_valid_maven_token(v))
                .or_else(|| managed_versions.get(&(g.clone(), a.clone())).cloned());
            let is_test = dep.scope.as_deref() == Some("test");
            deps.push((
                MavenCoord {
                    group_id: g,
                    artifact_id: a,
                    version,
                },
                is_test,
                dep.optional,
            ));
        }
        // Inherit non-test dependencies declared directly in parent POMs (e.g. corporate parent in .m2).
        if let Some(ref pe) = parent_eval {
            for (p_coord, p_test, p_opt) in &pe.deps {
                if *p_test || *p_opt {
                    continue;
                }
                let mut coord = p_coord.clone();
                if coord.version.is_none() {
                    coord.version = managed_versions
                        .get(&(coord.group_id.clone(), coord.artifact_id.clone()))
                        .cloned();
                }
                deps.push((coord, false, false));
            }
        }

        let group_id = props
            .get("project.groupId")
            .cloned()
            .filter(|g| is_valid_maven_token(g));
        let artifact_id = parsed
            .artifact_id
            .clone()
            .filter(|a| is_valid_maven_token(a));

        visiting.remove(&canon);
        let evaluated = Arc::new(EvaluatedPom {
            group_id,
            artifact_id,
            props,
            managed_versions,
            deps,
        });
        self.cache.insert(canon, Some(Arc::clone(&evaluated)));
        Some(evaluated)
    }
}

fn parse_gradle_coords_relaxed(text: &str) -> Vec<MavenCoord> {
    let mut coords = parse_gradle_coords(text);
    let mut seen: HashSet<(String, String)> = coords
        .iter()
        .map(|c| (c.group_id.clone(), c.artifact_id.clone()))
        .collect();
    // Also capture interpolated version strings like `"com.example:demo-lib:$demoVersion"`.
    for quote in ['"', '\''] {
        let mut rest = text;
        while let Some(start) = rest.find(quote) {
            let after = &rest[start + 1..];
            let Some(end) = after.find(quote) else {
                break;
            };
            let literal = &after[..end];
            rest = &after[end + 1..];
            if !literal.contains('$') || literal.contains(' ') || literal.len() > 200 {
                continue;
            }
            let parts: Vec<&str> = literal.split(':').collect();
            if parts.len() == 3 {
                let g = parts[0];
                let a = parts[1];
                if g.contains('.')
                    && is_valid_maven_token(g)
                    && is_valid_maven_token(a)
                    && seen.insert((g.to_string(), a.to_string()))
                {
                    coords.push(MavenCoord {
                        group_id: g.to_string(),
                        artifact_id: a.to_string(),
                        version: None,
                    });
                }
            }
        }
    }
    coords
}

fn parse_gradle_version_catalog(path: &Path) -> Vec<MavenCoord> {
    let Ok(text) = fs::read_to_string(path) else {
        return Vec::new();
    };
    let Ok(val) = text.parse::<toml::Value>() else {
        return Vec::new();
    };
    let mut versions: HashMap<String, String> = HashMap::new();
    if let Some(vt) = val.get("versions").and_then(|v| v.as_table()) {
        for (k, v) in vt {
            if let Some(s) = v.as_str() {
                if is_valid_maven_token(s) {
                    versions.insert(k.clone(), s.to_string());
                }
            }
        }
    }
    let Some(libs) = val.get("libraries").and_then(|v| v.as_table()) else {
        return Vec::new();
    };
    let mut coords = Vec::new();
    for (_alias, spec) in libs {
        if let Some(s) = spec.as_str() {
            coords.extend(parse_gradle_coords(&format!("\"{s}\"")));
            continue;
        }
        let Some(tbl) = spec.as_table() else {
            continue;
        };
        let (g, a) = if let Some(module) = tbl.get("module").and_then(|v| v.as_str()) {
            let Some((g, a)) = module.split_once(':') else {
                continue;
            };
            (g.trim().to_string(), a.trim().to_string())
        } else {
            let Some(g) = tbl.get("group").and_then(|v| v.as_str()) else {
                continue;
            };
            let Some(a) = tbl.get("name").and_then(|v| v.as_str()) else {
                continue;
            };
            (g.trim().to_string(), a.trim().to_string())
        };
        if !is_valid_maven_token(&g) || !is_valid_maven_token(&a) {
            continue;
        }
        let version = match tbl.get("version") {
            Some(toml::Value::String(v)) if is_valid_maven_token(v) => Some(v.clone()),
            Some(toml::Value::Table(vt)) => vt
                .get("ref")
                .and_then(|v| v.as_str())
                .and_then(|k| versions.get(k))
                .cloned(),
            _ => None,
        };
        coords.push(MavenCoord {
            group_id: g,
            artifact_id: a,
            version,
        });
    }
    coords
}

fn is_valid_jar_source_entry(entry: &str) -> bool {
    if entry.is_empty()
        || entry.starts_with('/')
        || entry.starts_with("META-INF/")
        || entry.contains("..")
        || entry.contains('\\')
        || entry.contains('!')
        || entry.contains('\0')
        || entry
            .chars()
            .any(|c| matches!(c, '*' | '?' | '[' | ']'))
    {
        return false;
    }
    let file_name = entry.rsplit('/').next().unwrap_or(entry);
    if matches!(
        file_name,
        "package-info.java" | "module-info.java" | "package-info.kt"
    ) {
        return false;
    }
    let ext = Path::new(file_name)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);
    matches!(
        ext.as_deref(),
        Some("java" | "kt" | "kts" | "scala" | "groovy")
    )
}

fn is_valid_jar_class_entry(entry: &str) -> bool {
    if entry.is_empty()
        || entry.starts_with('/')
        || entry.starts_with("META-INF/")
        || entry.contains("..")
        || entry.contains('\\')
        || entry.contains('!')
        || entry.contains('\0')
        || entry
            .chars()
            .any(|c| matches!(c, '*' | '?' | '[' | ']'))
    {
        return false;
    }
    let Some(stem) = entry.strip_suffix(".class") else {
        return false;
    };
    let file_stem = stem.rsplit('/').next().unwrap_or(stem);
    if file_stem.is_empty()
        || matches!(file_stem, "package-info" | "module-info")
        || file_stem.contains('$')
    {
        return false;
    }
    true
}

fn index_jar_pair(
    builder: &mut IndexBuilder<'_>,
    sources_jar: Option<&Path>,
    class_jar: Option<&Path>,
    origin_label: &str,
    priority: u8,
    seen_jars: &mut HashSet<PathBuf>,
) -> bool {
    let mut source_stems: HashSet<String> = HashSet::new();
    let mut indexed_any = false;

    if let Some(sjar) = sources_jar {
        if let Ok(canon) = fs::canonicalize(sjar) {
            if canon.is_file() && builder.is_allowed_jar(&canon) && seen_jars.insert(canon.clone()) {
                indexed_any = true;
                let jar_posix = to_posix_rel(&canon);
                let origin_idx = builder.push_origin(
                    origin_label.to_string(),
                    OriginPathKind::Jar(jar_posix),
                    ExternalDependencyEcosystem::Jvm,
                );
                let mut count = 0usize;
                let _ = zip_scan_cd(&canon, |entry| {
                    if count >= MAX_ENTRIES_PER_JAR || builder.budget_exhausted()
                    {
                        return true;
                    }
                    if !is_valid_jar_source_entry(entry) {
                        return false;
                    }
                    let stem_path = strip_known_ext(entry).to_string();
                    source_stems.insert(stem_path);
                    let name = entry.rsplit('/').next().unwrap_or(entry).to_string();
                    builder.push_entry(
                        origin_idx,
                        name,
                        entry.to_string(),
                        entry.to_string(),
                        priority,
                        false,
                    );
                    count += 1;
                    false
                });
            }
        }
    }

    if let Some(cjar) = class_jar {
        if let Ok(canon) = fs::canonicalize(cjar) {
            if canon.is_file() && builder.is_allowed_jar(&canon) && seen_jars.insert(canon.clone()) {
                indexed_any = true;
                let jar_posix = to_posix_rel(&canon);
                let origin_idx = builder.push_origin(
                    origin_label.to_string(),
                    OriginPathKind::Jar(jar_posix),
                    ExternalDependencyEcosystem::Jvm,
                );
                let mut count = 0usize;
                let _ = zip_scan_cd(&canon, |entry| {
                    if count >= MAX_ENTRIES_PER_JAR || builder.budget_exhausted()
                    {
                        return true;
                    }
                    if !is_valid_jar_class_entry(entry) {
                        return false;
                    }
                    if let Some(stem_path) = entry.strip_suffix(".class") {
                        if source_stems.contains(stem_path) {
                            return false;
                        }
                    }
                    let name = entry.rsplit('/').next().unwrap_or(entry).to_string();
                    builder.push_entry(
                        origin_idx,
                        name,
                        entry.to_string(),
                        entry.to_string(),
                        priority,
                        true,
                    );
                    count += 1;
                    false
                });
            }
        }
    }

    indexed_any
}

fn index_jdk_sources(builder: &mut IndexBuilder<'_>) {
    let Some(jdk_home) = builder.env.jdk_home() else {
        return;
    };
    let Some(src_zip) = find_jdk_source_zip(&jdk_home) else {
        return;
    };
    let origin_idx = builder.push_origin(
        "JDK".to_string(),
        OriginPathKind::Jdk,
        ExternalDependencyEcosystem::Jvm,
    );
    let mut seen: HashSet<String> = HashSet::new();
    let mut count = 0usize;
    let _ = zip_scan_cd(&src_zip, |entry| {
        if count >= MAX_JDK_ENTRIES || builder.budget_exhausted() {
            return true;
        }
        if !entry.ends_with(".java") {
            return false;
        }
        // JDK 9+ src.zip prefixes entries with the module name (`java.base/java/util/List.java`).
        let stripped = if entry.starts_with("java/") || entry.starts_with("javax/") {
            entry
        } else if let Some((_, rest)) = entry.split_once('/') {
            rest
        } else {
            return false;
        };
        if validate_jdk_source(stripped).is_err() {
            return false;
        }
        let name = stripped.rsplit('/').next().unwrap_or(stripped);
        if matches!(name, "package-info.java" | "module-info.java") {
            return false;
        }
        if !seen.insert(stripped.to_string()) {
            return false;
        }
        builder.push_entry(
            origin_idx,
            name.to_string(),
            stripped.to_string(),
            stripped.to_string(),
            2,
            false,
        );
        count += 1;
        false
    });
}

fn index_jvm_dependencies(builder: &mut IndexBuilder<'_>, manifest_dirs: &[PathBuf]) {
    let m2_root = builder.env.maven_repo_root();
    let gradle_root = builder.env.gradle_cache_root();
    if builder.env.m2_repo.is_none() {
        if let Some(home) = builder.env.home.as_ref() {
            let settings = home.join(".m2/settings.xml");
            if settings.is_file() {
                builder.watch_file(settings);
            }
        }
    }

    let mut pom_eval = PomEvalContext::new(
        builder.canon_cwd,
        m2_root.as_deref(),
        gradle_root.as_deref(),
    );
    let mut seed_queue: VecDeque<(MavenCoord, u8)> = VecDeque::new();
    let mut workspace_modules_with_src: HashSet<(String, String)> = HashSet::new();
    let mut has_jvm_project = false;

    for dir in manifest_dirs {
        if builder.budget_exhausted() {
            break;
        }
        let pom_path = dir.join("pom.xml");
        if pom_path.is_file() {
            has_jvm_project = true;
            builder.watch_file(pom_path.clone());
            let mut visiting = HashSet::new();
            if let Some(eval) = pom_eval.evaluate(&pom_path, 0, &mut visiting) {
                if let (Some(ref g), Some(ref a)) = (&eval.group_id, &eval.artifact_id) {
                    if dir.join("src").is_dir() {
                        workspace_modules_with_src.insert((g.clone(), a.clone()));
                    }
                }
                for (coord, _is_test, _is_optional) in &eval.deps {
                    seed_queue.push_back((coord.clone(), 0));
                }
            }
        }

        for gradle_name in ["build.gradle", "build.gradle.kts"] {
            let gpath = dir.join(gradle_name);
            if gpath.is_file() {
                has_jvm_project = true;
                builder.watch_file(gpath.clone());
                if let Ok(text) = fs::read_to_string(&gpath) {
                    for coord in parse_gradle_coords_relaxed(&text) {
                        seed_queue.push_back((coord, 0));
                    }
                }
            }
        }

        let catalog = dir.join("gradle/libs.versions.toml");
        if catalog.is_file() {
            has_jvm_project = true;
            builder.watch_file(catalog.clone());
            for coord in parse_gradle_version_catalog(&catalog) {
                seed_queue.push_back((coord, 0));
            }
        }
    }

    // BFS across direct + transitive Maven/Gradle dependencies (nearest definition wins).
    let mut visited_ga: HashSet<(String, String)> = HashSet::new();
    let mut seen_jars: HashSet<PathBuf> = HashSet::new();
    let mut indexed_jar_count = 0usize;

    while let Some((coord, depth)) = seed_queue.pop_front() {
        if builder.budget_exhausted() || indexed_jar_count >= MAX_INDEXED_JARS {
            break;
        }
        let ga = (coord.group_id.clone(), coord.artifact_id.clone());
        if workspace_modules_with_src.contains(&ga) || !visited_ga.insert(ga) {
            continue;
        }
        let Some(files) = locate_jvm_artifact(&coord, m2_root.as_deref(), gradle_root.as_deref())
        else {
            continue;
        };

        let origin_label = format!("{}:{}:{}", coord.group_id, coord.artifact_id, files.version);
        let priority = if depth == 0 { 0 } else { 1 };
        if index_jar_pair(
            builder,
            files.sources_jar.as_deref(),
            files.class_jar.as_deref(),
            &origin_label,
            priority,
            &mut seen_jars,
        ) {
            indexed_jar_count += 1;
        }

        if depth < MAX_TRANSITIVE_DEPTH {
            if let Some(ref pom_file) = files.pom_file {
                let mut visiting = HashSet::new();
                if let Some(eval) = pom_eval.evaluate(pom_file, 0, &mut visiting) {
                    for (t_coord, is_test, is_optional) in &eval.deps {
                        if *is_test || *is_optional {
                            continue;
                        }
                        let t_ga = (t_coord.group_id.clone(), t_coord.artifact_id.clone());
                        if !visited_ga.contains(&t_ga) && !workspace_modules_with_src.contains(&t_ga)
                        {
                            seed_queue.push_back((t_coord.clone(), depth + 1));
                        }
                    }
                }
            }
        }
    }

    // Workspace local `libs/` and `lib/` JARs.
    for dir in manifest_dirs {
        if builder.budget_exhausted() || indexed_jar_count >= MAX_INDEXED_JARS {
            break;
        }
        for sub in ["libs", "lib"] {
            let lib_dir = dir.join(sub);
            if !lib_dir.is_dir() {
                continue;
            }
            let Ok(rd) = fs::read_dir(&lib_dir) else {
                continue;
            };
            for entry in rd.flatten() {
                if builder.budget_exhausted() || indexed_jar_count >= MAX_INDEXED_JARS {
                    break;
                }
                if !entry.file_type().is_ok_and(|t| t.is_file()) {
                    continue;
                }
                let name = entry.file_name().to_string_lossy().into_owned();
                if !name.ends_with(".jar") || is_skippable_aux_jar(&name) {
                    continue;
                }
                has_jvm_project = true;
                let path = entry.path();
                if name.ends_with("-sources.jar") {
                    if index_jar_pair(builder, Some(&path), None, &name, 0, &mut seen_jars) {
                        indexed_jar_count += 1;
                    }
                } else {
                    let sibling = name
                        .strip_suffix(".jar")
                        .map(|base| lib_dir.join(format!("{base}-sources.jar")))
                        .filter(|p| p.is_file());
                    if index_jar_pair(
                        builder,
                        sibling.as_deref(),
                        Some(&path),
                        &name,
                        0,
                        &mut seen_jars,
                    ) {
                        indexed_jar_count += 1;
                    }
                }
            }
        }
    }

    if has_jvm_project && !builder.budget_exhausted() {
        index_jdk_sources(builder);
    }
}

// ---------------------------------------------------------------------------
// 2. Shared Filesystem Dependency File Walker
// ---------------------------------------------------------------------------

fn external_open_path(canon_cwd: &Path, canon_file: &Path, force_external: bool) -> String {
    if !force_external {
        if let Ok(rel) = canon_file.strip_prefix(canon_cwd) {
            return to_posix_rel(rel);
        }
    }
    format!(
        "{EXTERNAL_FILE_PREFIX}{}",
        friendly_external_display_path(canon_file)
    )
}

#[allow(clippy::too_many_arguments)]
fn walk_dep_source_dir<F>(
    builder: &mut IndexBuilder<'_>,
    root_dir: &Path,
    display_prefix: &str,
    origin_idx: u32,
    priority: u8,
    force_external: bool,
    max_files: usize,
    eco_budget: &mut usize,
    accept_file: F,
) where
    F: Fn(&str) -> bool,
{
    let Ok(canon_root) = fs::canonicalize(root_dir) else {
        return;
    };
    if !canon_root.is_dir() {
        return;
    }
    let mut stack = vec![canon_root.clone()];
    let mut local_count = 0usize;

    while let Some(dir) = stack.pop() {
        if local_count >= max_files || *eco_budget == 0 || builder.budget_exhausted() {
            break;
        }
        let Ok(rd) = fs::read_dir(&dir) else {
            continue;
        };
        let mut subdirs = Vec::new();
        for entry in rd.flatten() {
            if local_count >= max_files || *eco_budget == 0 || builder.budget_exhausted() {
                break;
            }
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.is_empty() || name.starts_with('.') {
                continue;
            }
            let path = entry.path();
            if ft.is_dir() {
                if matches!(
                    name.as_str(),
                    "node_modules" | "target" | "__pycache__" | "testdata" | "tests" | "__tests__" | "vendor"
                ) || name.ends_with(".dist-info")
                    || name.ends_with(".egg-info")
                {
                    continue;
                }
                subdirs.push(path);
            } else if ft.is_file() {
                if !accept_file(&name) {
                    continue;
                }
                if is_sensitive_external_path(&path) {
                    continue;
                }
                let Ok(rel) = path.strip_prefix(&canon_root) else {
                    continue;
                };
                let rel_posix = to_posix_rel(rel);
                let display_path = if display_prefix.is_empty() {
                    rel_posix
                } else {
                    format!("{display_prefix}/{rel_posix}")
                };
                let open_target = external_open_path(builder.canon_cwd, &path, force_external);
                builder.push_entry(origin_idx, name, open_target, display_path, priority, false);
                local_count += 1;
                *eco_budget -= 1;
            }
        }
        subdirs.sort();
        for sub in subdirs.into_iter().rev() {
            stack.push(sub);
        }
    }
}

// ---------------------------------------------------------------------------
// 3. Rust External Dependencies (Cargo.toml / Cargo.lock / Cargo Registry)
// ---------------------------------------------------------------------------

fn collect_cargo_direct_deps(cargo_toml: &Path, direct_names: &mut HashSet<String>) {
    let Ok(text) = fs::read_to_string(cargo_toml) else {
        return;
    };
    let Ok(val) = text.parse::<toml::Value>() else {
        return;
    };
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
            let pkg_name = spec
                .as_table()
                .and_then(|t| t.get("package"))
                .and_then(|v| v.as_str())
                .unwrap_or(dep_key.as_str());
            direct_names.insert(normalize_crate_name(pkg_name));
        }
    }
}

fn index_rust_dependencies(builder: &mut IndexBuilder<'_>, manifest_dirs: &[PathBuf]) {
    let mut direct_names: HashSet<String> = HashSet::new();
    let mut lock_pkgs = Vec::new();
    for dir in manifest_dirs {
        if builder.budget_exhausted() {
            break;
        }
        let toml_path = dir.join("Cargo.toml");
        if toml_path.is_file() {
            builder.watch_file(toml_path.clone());
            collect_cargo_direct_deps(&toml_path, &mut direct_names);
        }
        let lock_path = dir.join("Cargo.lock");
        if lock_path.is_file() {
            builder.watch_file(lock_path.clone());
            lock_pkgs.extend(parse_cargo_lock(&lock_path));
        }
    }
    if lock_pkgs.is_empty() && direct_names.is_empty() {
        return;
    }
    let Some(cargo_home) = builder.env.cargo_home() else {
        return;
    };

    // Prioritize direct Cargo.toml dependencies before transitive Cargo.lock crates.
    lock_pkgs.sort_by_key(|pkg| !direct_names.contains(&normalize_crate_name(&pkg.name)));

    let mut seen_crates: HashSet<(String, String)> = HashSet::new();
    let mut eco_budget = MAX_NON_JVM_FILES_PER_ECOSYSTEM;
    let mut crate_count = 0usize;

    for pkg in lock_pkgs {
        if crate_count >= MAX_RUST_CRATES || eco_budget == 0 || builder.budget_exhausted() {
            break;
        }
        // Skip workspace-local packages (they have no `source` field in Cargo.lock).
        let Some(ref source) = pkg.source else {
            continue;
        };
        if !seen_crates.insert((pkg.name.clone(), pkg.version.clone())) {
            continue;
        }
        let found = if source.starts_with("git+") {
            find_cargo_git_crate_src(&cargo_home, &pkg.name)
                .or_else(|| find_cargo_registry_crate_src(&cargo_home, &pkg.name, Some(&pkg.version)))
        } else {
            find_cargo_registry_crate_src(&cargo_home, &pkg.name, Some(&pkg.version))
                .or_else(|| find_cargo_git_crate_src(&cargo_home, &pkg.name))
        };
        let Some((src_dir, origin)) = found else {
            continue;
        };
        let priority = if direct_names.contains(&normalize_crate_name(&pkg.name)) {
            0
        } else {
            1
        };
        let origin_idx = builder.push_origin(
            origin,
            OriginPathKind::File,
            ExternalDependencyEcosystem::Rust,
        );
        walk_dep_source_dir(
            builder,
            &src_dir,
            &pkg.name,
            origin_idx,
            priority,
            true,
            400,
            &mut eco_budget,
            |name| name.ends_with(".rs"),
        );
        crate_count += 1;
    }
}

// ---------------------------------------------------------------------------
// 4. Go External Dependencies (go.mod / GOMODCACHE)
// ---------------------------------------------------------------------------

fn index_go_dependencies(builder: &mut IndexBuilder<'_>, manifest_dirs: &[PathBuf]) {
    let mut targets: Vec<(String, PathBuf)> = Vec::new();
    let mut seen_mods: HashSet<String> = HashSet::new();
    let mod_cache = builder.env.go_mod_cache();

    for dir in manifest_dirs {
        if builder.budget_exhausted() {
            break;
        }
        let gomod_path = dir.join("go.mod");
        if !gomod_path.is_file() {
            continue;
        }
        builder.watch_file(gomod_path.clone());
        let Ok(text) = fs::read_to_string(&gomod_path) else {
            continue;
        };
        let (requires, replaces) = parse_go_mod(&text);
        for req in requires {
            if targets.len() >= MAX_GO_MODULES {
                break;
            }
            let key = format!("{}@{}", req.module, req.version);
            if !seen_mods.insert(key.clone()) {
                continue;
            }
            if let Some(rep) = replaces.iter().find(|r| r.old_module == req.module) {
                if rep.new_version.is_none()
                    && (rep.new_target.starts_with('.') || rep.new_target.starts_with('/'))
                {
                    let target_dir = if rep.new_target.starts_with('/') {
                        PathBuf::from(&rep.new_target)
                    } else {
                        dir.join(&rep.new_target)
                    };
                    if target_dir.is_dir() {
                        targets.push((req.module, target_dir));
                    }
                    continue;
                }
                if let (Some(cache), Some(ver)) = (mod_cache.as_ref(), rep.new_version.as_deref()) {
                    let mod_root =
                        cache.join(format!("{}@{ver}", go_escape_module_path(&rep.new_target)));
                    if mod_root.is_dir() {
                        targets.push((format!("{}@{ver}", rep.new_target), mod_root));
                    }
                    continue;
                }
            }
            if let Some(cache) = mod_cache.as_ref() {
                let mod_root = cache.join(format!(
                    "{}@{}",
                    go_escape_module_path(&req.module),
                    req.version
                ));
                if mod_root.is_dir() {
                    targets.push((key, mod_root));
                }
            }
        }
    }

    let mut eco_budget = MAX_NON_JVM_FILES_PER_ECOSYSTEM;
    for (origin, mod_dir) in targets {
        if eco_budget == 0 || builder.budget_exhausted() {
            break;
        }
        let mod_prefix = origin.split('@').next().unwrap_or(&origin);
        let origin_idx = builder.push_origin(
            origin.clone(),
            OriginPathKind::File,
            ExternalDependencyEcosystem::Go,
        );
        walk_dep_source_dir(
            builder,
            &mod_dir,
            mod_prefix,
            origin_idx,
            0,
            true,
            300,
            &mut eco_budget,
            |name| name.ends_with(".go") && !name.ends_with("_test.go"),
        );
    }
}

// ---------------------------------------------------------------------------
// 5. Python External Dependencies (.venv / site-packages)
// ---------------------------------------------------------------------------

fn index_python_dependencies(builder: &mut IndexBuilder<'_>, manifest_dirs: &[PathBuf]) {
    let mut has_python = false;
    for dir in manifest_dirs {
        if builder.budget_exhausted() {
            break;
        }
        for manifest in ["pyproject.toml", "requirements.txt", "poetry.lock", "uv.lock"] {
            let p = dir.join(manifest);
            if p.is_file() {
                has_python = true;
                builder.watch_file(p);
            }
        }
        for venv in [".venv", "venv", ".env", "env"] {
            let cfg = dir.join(venv).join("pyvenv.cfg");
            if cfg.is_file() {
                has_python = true;
                builder.watch_file(cfg);
            }
        }
    }
    if !has_python {
        return;
    }

    let mut root_dirs: Vec<PathBuf> = Vec::new();
    let mut seen_roots: HashSet<PathBuf> = HashSet::new();
    for dir in manifest_dirs {
        if builder.budget_exhausted() {
            break;
        }
        for venv in [".venv", "venv", ".env", "env"] {
            let vdir = dir.join(venv);
            if vdir.is_dir() {
                for sp in super::find_venv_site_packages(&vdir) {
                    if let Ok(canon) = fs::canonicalize(&sp) {
                        if seen_roots.insert(canon.clone()) {
                            root_dirs.push(canon);
                        }
                    }
                    for editable in super::parse_pth_editable_dirs(&sp) {
                        if let Ok(canon) = fs::canonicalize(&editable) {
                            if seen_roots.insert(canon.clone()) {
                                root_dirs.push(canon);
                            }
                        }
                    }
                }
            }
        }
    }
    for root in collect_python_roots(builder.canon_cwd, "", builder.env)
        .into_iter()
        .filter(|r| !r.is_stdlib)
    {
        if seen_roots.insert(root.dir.clone()) {
            root_dirs.push(root.dir);
        }
    }
    let mut eco_budget = MAX_NON_JVM_FILES_PER_ECOSYSTEM;

    for root_dir in root_dirs {
        if eco_budget == 0 || builder.budget_exhausted() {
            break;
        }
        let Ok(rd) = fs::read_dir(&root_dir) else {
            continue;
        };
        let mut entries: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
        entries.sort();
        for item in entries {
            if eco_budget == 0 || builder.budget_exhausted() {
                break;
            }
            let Some(name) = item.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if name.starts_with('.')
                || name.starts_with('_')
                || name.ends_with(".dist-info")
                || name.ends_with(".egg-info")
                || matches!(name, "pip" | "setuptools" | "wheel" | "pkg_resources")
            {
                continue;
            }
            if item.is_dir() {
                let origin_idx = builder.push_origin(
                    format!("site-packages · {name}"),
                    OriginPathKind::File,
                    ExternalDependencyEcosystem::Python,
                );
                walk_dep_source_dir(
                    builder,
                    &item,
                    name,
                    origin_idx,
                    0,
                    true,
                    250,
                    &mut eco_budget,
                    |fname| {
                        (fname.ends_with(".py") || fname.ends_with(".pyi"))
                            && !fname.starts_with("test_")
                    },
                );
            } else if item.is_file() && (name.ends_with(".py") || name.ends_with(".pyi")) {
                if let Ok(canon) = fs::canonicalize(&item) {
                    if !is_sensitive_external_path(&canon) {
                        let pkg = strip_known_ext(name);
                        let origin_idx = builder.push_origin(
                            format!("site-packages · {pkg}"),
                            OriginPathKind::File,
                            ExternalDependencyEcosystem::Python,
                        );
                        let open_target = external_open_path(builder.canon_cwd, &canon, true);
                        builder.push_entry(
                            origin_idx,
                            name.to_string(),
                            open_target,
                            name.to_string(),
                            0,
                            false,
                        );
                        eco_budget -= 1;
                    }
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// 6. Node / TypeScript Direct Dependencies (package.json -> node_modules)
// ---------------------------------------------------------------------------

fn read_node_pkg_version(pkg_dir: &Path) -> Option<String> {
    let text = fs::read_to_string(pkg_dir.join("package.json")).ok()?;
    let json: serde_json::Value = serde_json::from_str(&text).ok()?;
    json.get("version")
        .and_then(|v| v.as_str())
        .filter(|v| !v.is_empty())
        .map(String::from)
}

fn find_node_pkg_dir(start_dir: &Path, canon_cwd: &Path, rel_in_nm: &str) -> Option<PathBuf> {
    let mut cur = start_dir;
    loop {
        let candidate = cur.join("node_modules").join(rel_in_nm);
        if candidate.is_dir() {
            if let Ok(canon) = fs::canonicalize(&candidate) {
                return Some(canon);
            }
        }
        if cur == canon_cwd {
            break;
        }
        match cur.parent() {
            Some(parent) if parent.starts_with(canon_cwd) => cur = parent,
            _ => break,
        }
    }
    None
}

fn is_node_dep_typed_filename(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.ends_with(".d.ts")
        || lower.ends_with(".d.mts")
        || lower.ends_with(".d.cts")
        || lower.ends_with(".ts")
        || lower.ends_with(".tsx")
        || lower.ends_with(".mts")
}

fn is_node_dep_js_filename(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    !lower.ends_with(".min.js")
        && (lower.ends_with(".js") || lower.ends_with(".mjs") || lower.ends_with(".cjs"))
}

fn index_node_dependencies(builder: &mut IndexBuilder<'_>, manifest_dirs: &[PathBuf]) {
    let mut seen_pkg_dirs: HashSet<PathBuf> = HashSet::new();
    let mut eco_budget = MAX_NON_JVM_FILES_PER_ECOSYSTEM;
    let mut pkg_count = 0usize;

    for dir in manifest_dirs {
        if pkg_count >= MAX_NODE_PACKAGES || eco_budget == 0 || builder.budget_exhausted() {
            break;
        }
        let pkg_json_path = dir.join("package.json");
        if !pkg_json_path.is_file() {
            continue;
        }
        builder.watch_file(pkg_json_path.clone());
        let Ok(text) = fs::read_to_string(&pkg_json_path) else {
            continue;
        };
        let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) else {
            continue;
        };

        let mut dep_names: Vec<String> = Vec::new();
        let mut dep_seen: HashSet<String> = HashSet::new();
        for section in [
            "dependencies",
            "peerDependencies",
            "devDependencies",
            "optionalDependencies",
        ] {
            if let Some(obj) = json.get(section).and_then(|v| v.as_object()) {
                for key in obj.keys() {
                    if !key.is_empty()
                        && !key.contains("..")
                        && !key.contains('\\')
                        && dep_seen.insert(key.clone())
                    {
                        dep_names.push(key.clone());
                    }
                }
            }
        }

        for pkg_name in dep_names {
            if pkg_count >= MAX_NODE_PACKAGES || eco_budget == 0 || builder.budget_exhausted() {
                break;
            }
            if Path::new(&pkg_name)
                .components()
                .any(|c| !matches!(c, Component::Normal(_)))
            {
                continue;
            }

            let pkg_dir = find_node_pkg_dir(dir, builder.canon_cwd, &pkg_name);
            let types_rel = format!("@types/{}", types_pkg_name(&pkg_name));
            let types_dir = if !pkg_name.starts_with("@types/") {
                find_node_pkg_dir(dir, builder.canon_cwd, &types_rel)
            } else {
                None
            };

            let mut indexed_typed = false;
            if let Some(ref pdir) = pkg_dir {
                if seen_pkg_dirs.insert(pdir.clone()) {
                    let origin = match read_node_pkg_version(pdir) {
                        Some(v) => format!("{pkg_name}@{v}"),
                        None => pkg_name.clone(),
                    };
                    let origin_idx = builder.push_origin(
                        origin,
                        OriginPathKind::File,
                        ExternalDependencyEcosystem::Node,
                    );
                    let before = builder.entries.len();
                    walk_dep_source_dir(
                        builder,
                        pdir,
                        &pkg_name,
                        origin_idx,
                        0,
                        false,
                        MAX_FILES_PER_NODE_PKG,
                        &mut eco_budget,
                        is_node_dep_typed_filename,
                    );
                    if builder.entries.len() > before {
                        indexed_typed = true;
                        pkg_count += 1;
                    } else if types_dir.is_none() {
                        walk_dep_source_dir(
                            builder,
                            pdir,
                            &pkg_name,
                            origin_idx,
                            0,
                            false,
                            MAX_FILES_PER_NODE_PKG,
                            &mut eco_budget,
                            is_node_dep_js_filename,
                        );
                        if builder.entries.len() > before {
                            pkg_count += 1;
                        }
                    }
                }
            }

            if !indexed_typed {
                if let Some(ref tdir) = types_dir {
                    if seen_pkg_dirs.insert(tdir.clone()) {
                        let origin = match read_node_pkg_version(tdir) {
                            Some(v) => format!("{types_rel}@{v}"),
                            None => types_rel.clone(),
                        };
                        let origin_idx = builder.push_origin(
                            origin,
                            OriginPathKind::File,
                            ExternalDependencyEcosystem::Node,
                        );
                        let before = builder.entries.len();
                        walk_dep_source_dir(
                            builder,
                            tdir,
                            &types_rel,
                            origin_idx,
                            0,
                            false,
                            MAX_FILES_PER_NODE_PKG,
                            &mut eco_budget,
                            is_node_dep_typed_filename,
                        );
                        if builder.entries.len() > before {
                            pkg_count += 1;
                        }
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project_files::read_workspace_file;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(label: &str) -> PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(1);
        let id = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "helm-ext-search-{label}-{}-{id}-{}",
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

            buf.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
            buf.extend_from_slice(&20u16.to_le_bytes());
            buf.extend_from_slice(&0u16.to_le_bytes());
            buf.extend_from_slice(&0u16.to_le_bytes());
            buf.extend_from_slice(&0u16.to_le_bytes());
            buf.extend_from_slice(&0u16.to_le_bytes());
            buf.extend_from_slice(&crc.to_le_bytes());
            buf.extend_from_slice(&size.to_le_bytes());
            buf.extend_from_slice(&size.to_le_bytes());
            buf.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
            buf.extend_from_slice(&0u16.to_le_bytes());
            buf.extend_from_slice(name_bytes);
            buf.extend_from_slice(data);

            central.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
            central.extend_from_slice(&20u16.to_le_bytes());
            central.extend_from_slice(&20u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&crc.to_le_bytes());
            central.extend_from_slice(&size.to_le_bytes());
            central.extend_from_slice(&size.to_le_bytes());
            central.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u32.to_le_bytes());
            central.extend_from_slice(&offset.to_le_bytes());
            central.extend_from_slice(name_bytes);
        }

        let cd_offset = buf.len() as u32;
        let cd_size = central.len() as u32;
        let count = entries.len() as u16;
        buf.extend_from_slice(&central);

        buf.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes());
        buf.extend_from_slice(&count.to_le_bytes());
        buf.extend_from_slice(&count.to_le_bytes());
        buf.extend_from_slice(&cd_size.to_le_bytes());
        buf.extend_from_slice(&cd_offset.to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes());

        fs::write(path, buf).unwrap();
    }

    #[test]
    fn camel_case_matcher_matches_acronyms_and_rejects_noise() {
        assert!(matches_camel_case("TaskPayloadDTO", "TPD"));
        assert!(matches_camel_case("TaskPayloadDTO", "TPDTO"));
        assert!(matches_camel_case("TaskPayloadDTO", "TaskDTO"));
        assert!(matches_camel_case("NullPointerException", "NPE"));
        assert!(matches_camel_case("HTMLParser", "HP"));
        assert!(matches_camel_case("widget_param", "wp"));
        assert!(!matches_camel_case("types", "HEAD"));
        assert!(!matches_camel_case("App", "XYZ"));
        assert!(!matches_camel_case("TaskPayloadDTO", "T"));
    }

    #[test]
    fn maven_search_indexes_multirepo_parent_bom_and_transitive_jars() {
        let root = temp_dir("maven-search");
        let ws = root.join("workspace");
        let m2 = root.join("m2");
        fs::create_dir_all(ws.join("repo-console/sub-service/src/main/java")).unwrap();
        fs::create_dir_all(&m2).unwrap();

        // External parent BOM in .m2 defines version property + dependencyManagement
        let parent_dir = m2.join("com/example/platform/platform-parent/3.0.0");
        fs::create_dir_all(&parent_dir).unwrap();
        fs::write(
            parent_dir.join("platform-parent-3.0.0.pom"),
            r#"<project>
                <properties>
                    <sdk.version>1.0-SNAPSHOT</sdk.version>
                </properties>
                <dependencyManagement>
                    <dependencies>
                        <dependency>
                            <groupId>com.example</groupId>
                            <artifactId>demo-sdk</artifactId>
                            <version>${sdk.version}</version>
                        </dependency>
                    </dependencies>
                </dependencyManagement>
            </project>"#,
        )
        .unwrap();

        // Multi-repo root pom inside repo-console
        fs::write(
            ws.join("repo-console/pom.xml"),
            r#"<project>
                <parent>
                    <groupId>com.example.platform</groupId>
                    <artifactId>platform-parent</artifactId>
                    <version>3.0.0</version>
                    <relativePath/>
                </parent>
                <groupId>com.example</groupId>
                <artifactId>repo-console</artifactId>
                <version>1.0.0</version>
                <modules>
                    <module>sub-service</module>
                </modules>
            </project>"#,
        )
        .unwrap();

        // Submodule pom depends on demo-sdk (version inherited from .m2 parent)
        fs::write(
            ws.join("repo-console/sub-service/pom.xml"),
            r#"<project>
                <parent>
                    <groupId>com.example</groupId>
                    <artifactId>repo-console</artifactId>
                    <version>1.0.0</version>
                    <relativePath>../pom.xml</relativePath>
                </parent>
                <artifactId>sub-service</artifactId>
                <dependencies>
                    <dependency>
                        <groupId>com.example</groupId>
                        <artifactId>demo-sdk</artifactId>
                    </dependency>
                </dependencies>
            </project>"#,
        )
        .unwrap();

        // Direct dependency demo-sdk (with sources jar) depends transitively on demo-domain (class jar only)
        let sdk_dir = m2.join("com/example/demo-sdk/1.0-SNAPSHOT");
        fs::create_dir_all(&sdk_dir).unwrap();
        fs::write(
            sdk_dir.join("demo-sdk-1.0-SNAPSHOT.pom"),
            r#"<project>
                <groupId>com.example</groupId>
                <artifactId>demo-sdk</artifactId>
                <version>1.0-SNAPSHOT</version>
                <dependencies>
                    <dependency>
                        <groupId>com.example</groupId>
                        <artifactId>demo-domain</artifactId>
                        <version>${project.version}</version>
                    </dependency>
                    <dependency>
                        <groupId>junit</groupId>
                        <artifactId>junit</artifactId>
                        <version>4.13</version>
                        <scope>test</scope>
                    </dependency>
                </dependencies>
            </project>"#,
        )
        .unwrap();
        write_test_jar(
            &sdk_dir.join("demo-sdk-1.0-SNAPSHOT.jar"),
            &[
                ("com/example/sdk/SdkClient.class", b"\xCA\xFE\xBA\xBE"),
                ("com/example/sdk/SdkClient$Builder.class", b"\xCA\xFE\xBA\xBE"),
            ],
        );
        write_test_jar(
            &sdk_dir.join("demo-sdk-1.0-SNAPSHOT-sources.jar"),
            &[(
                "com/example/sdk/SdkClient.java",
                b"package com.example.sdk;\npublic class SdkClient {}\n",
            )],
        );

        let domain_dir = m2.join("com/example/demo-domain/1.0-SNAPSHOT");
        write_test_jar(
            &domain_dir.join("demo-domain-1.0-SNAPSHOT.jar"),
            &[
                ("com/example/domain/model/TaskPayloadDTO.class", b"\xCA\xFE\xBA\xBE"),
                ("com/example/domain/model/TaskPayloadDTO$1.class", b"\xCA\xFE\xBA\xBE"),
                ("META-INF/MANIFEST.MF", b"Manifest-Version: 1.0\n"),
            ],
        );

        // Transitive test dependency must NOT be indexed.
        let junit_dir = m2.join("junit/junit/4.13");
        write_test_jar(
            &junit_dir.join("junit-4.13.jar"),
            &[("org/junit/JunitOnlyAssert.class", b"\xCA\xFE\xBA\xBE")],
        );

        let env = EnvContext {
            m2_repo: Some(m2),
            ..Default::default()
        };

        // 1. Transitive class jar match by class name
        let dto_hits =
            search_external_dependencies_with_env(&ws, "TaskPayloadDTO", &env, false).unwrap();
        assert_eq!(dto_hits.len(), 1);
        assert_eq!(dto_hits[0].name, "TaskPayloadDTO.class");
        assert_eq!(dto_hits[0].display_path, "com/example/domain/model/TaskPayloadDTO.class");
        assert_eq!(dto_hits[0].origin, "com.example:demo-domain:1.0-SNAPSHOT");
        assert!(dto_hits[0].is_decompiled);
        assert!(dto_hits[0].path.starts_with("jar:"));

        // 2. CamelCase search finds transitive DTO
        let camel_hits =
            search_external_dependencies_with_env(&ws, "TPDTO", &env, false).unwrap();
        assert_eq!(camel_hits.len(), 1);
        assert_eq!(camel_hits[0].name, "TaskPayloadDTO.class");

        // 3. Dotted FQN search works too
        let fqn_hits = search_external_dependencies_with_env(
            &ws,
            "com.example.domain.model.TaskPayloadDTO",
            &env,
            false,
        )
        .unwrap();
        assert_eq!(fqn_hits.len(), 1);

        // 4. Sources JAR preferred over class JAR (no duplicate .class entry)
        let sdk_hits =
            search_external_dependencies_with_env(&ws, "SdkClient", &env, false).unwrap();
        assert_eq!(sdk_hits.len(), 1);
        assert_eq!(sdk_hits[0].name, "SdkClient.java");
        assert!(!sdk_hits[0].is_decompiled);
        assert!(sdk_hits[0].path.ends_with("demo-sdk-1.0-SNAPSHOT-sources.jar!com/example/sdk/SdkClient.java"));

        // 5. Transitive test-scope dependency excluded
        let junit_hits =
            search_external_dependencies_with_env(&ws, "JunitOnlyAssert", &env, false).unwrap();
        assert!(junit_hits.is_empty());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn polyglot_search_indexes_rust_go_node_python_and_jdk_and_invalidates_cache() {
        let root = temp_dir("polyglot-search");
        let ws = root.join("workspace");
        let cargo_home = root.join("cargo");
        let gomodcache = root.join("gomod");
        let jdk_home = root.join("jdk");

        // Rust repo
        fs::create_dir_all(ws.join("rust-svc/src")).unwrap();
        fs::write(
            ws.join("rust-svc/Cargo.toml"),
            "[package]\nname = \"rust-svc\"\nversion = \"0.1.0\"\n[dependencies]\ndemo_codec = \"1.0.0\"\n",
        )
        .unwrap();
        fs::write(
            ws.join("rust-svc/Cargo.lock"),
            "version = 3\n\n[[package]]\nname = \"demo_codec\"\nversion = \"1.0.0\"\nsource = \"registry+https://example.com\"\n",
        )
        .unwrap();
        let crate_src = cargo_home.join("registry/src/idx/demo_codec-1.0.0/src");
        fs::create_dir_all(&crate_src).unwrap();
        fs::write(crate_src.join("decoder.rs"), "pub struct FrameDecoder;\n").unwrap();

        // Go repo
        fs::create_dir_all(ws.join("go-svc")).unwrap();
        fs::write(
            ws.join("go-svc/go.mod"),
            "module example.com/svc\n\ngo 1.22\n\nrequire github.com/ExampleOrg/NetKit v1.2.0\n",
        )
        .unwrap();
        let go_pkg = gomodcache.join("github.com/!example!org/!net!kit@v1.2.0/transport");
        fs::create_dir_all(&go_pkg).unwrap();
        fs::write(go_pkg.join("dialer.go"), "package transport\n").unwrap();

        // Node repo
        fs::create_dir_all(ws.join("web/node_modules/demo-ui/dist")).unwrap();
        fs::write(
            ws.join("web/package.json"),
            r#"{"name":"web","dependencies":{"demo-ui":"2.0.0"}}"#,
        )
        .unwrap();
        fs::write(
            ws.join("web/node_modules/demo-ui/package.json"),
            r#"{"name":"demo-ui","version":"2.0.0"}"#,
        )
        .unwrap();
        fs::write(
            ws.join("web/node_modules/demo-ui/dist/ModalBox.d.ts"),
            "export declare function ModalBox(): void;\n",
        )
        .unwrap();

        // Python repo
        let py_sp = ws.join("py-svc/.venv/lib/python3.12/site-packages/demo_http");
        fs::create_dir_all(&py_sp).unwrap();
        fs::write(ws.join("py-svc/.venv/pyvenv.cfg"), "version = 3.12.0\n").unwrap();
        fs::write(py_sp.join("session_pool.py"), "class SessionPool: pass\n").unwrap();

        // Minimal pom.xml + JDK src.zip
        fs::create_dir_all(ws.join("java-svc")).unwrap();
        fs::write(ws.join("java-svc/pom.xml"), "<project></project>").unwrap();
        write_test_jar(
            &jdk_home.join("lib/src.zip"),
            &[(
                "java.base/java/util/ArrayList.java",
                b"package java.util;\npublic class ArrayList {}\n",
            )],
        );

        let env = EnvContext {
            cargo_home: Some(cargo_home),
            go_mod_cache: Some(gomodcache),
            java_home: Some(jdk_home),
            ..Default::default()
        };

        let rust_hits = search_external_dependencies_with_env(&ws, "decoder", &env, true).unwrap();
        assert_eq!(rust_hits.len(), 1);
        assert_eq!(rust_hits[0].ecosystem, ExternalDependencyEcosystem::Rust);
        assert!(rust_hits[0].path.starts_with("external:"));
        assert!(read_workspace_file(&ws, &rust_hits[0].path).is_ok());

        let go_hits = search_external_dependencies_with_env(&ws, "dialer", &env, true).unwrap();
        assert_eq!(go_hits.len(), 1);
        assert_eq!(go_hits[0].ecosystem, ExternalDependencyEcosystem::Go);
        assert!(read_workspace_file(&ws, &go_hits[0].path).is_ok());

        let node_hits = search_external_dependencies_with_env(&ws, "ModalBox", &env, true).unwrap();
        assert_eq!(node_hits.len(), 1);
        assert_eq!(node_hits[0].ecosystem, ExternalDependencyEcosystem::Node);
        assert_eq!(node_hits[0].path, "web/node_modules/demo-ui/dist/ModalBox.d.ts");
        assert!(read_workspace_file(&ws, &node_hits[0].path).is_ok());

        let py_hits =
            search_external_dependencies_with_env(&ws, "session_pool", &env, true).unwrap();
        assert_eq!(py_hits.len(), 1);
        assert_eq!(py_hits[0].ecosystem, ExternalDependencyEcosystem::Python);
        assert!(py_hits[0].path.starts_with("external:"));
        assert!(read_workspace_file(&ws, &py_hits[0].path).is_ok());

        let jdk_hits =
            search_external_dependencies_with_env(&ws, "ArrayList", &env, true).unwrap();
        assert_eq!(jdk_hits.len(), 1);
        assert_eq!(jdk_hits[0].path, "jdk:/java/util/ArrayList.java");
        assert_eq!(jdk_hits[0].origin, "JDK");

        // Cache invalidates when package.json adds a new dependency.
        fs::create_dir_all(ws.join("web/node_modules/fresh-kit")).unwrap();
        fs::write(
            ws.join("web/node_modules/fresh-kit/package.json"),
            r#"{"name":"fresh-kit","version":"1.0.0"}"#,
        )
        .unwrap();
        fs::write(
            ws.join("web/node_modules/fresh-kit/FreshToken.d.ts"),
            "export type FreshToken = string;\n",
        )
        .unwrap();
        fs::write(
            ws.join("web/package.json"),
            r#"{"name":"web","dependencies":{"demo-ui":"2.0.0","fresh-kit":"1.0.0"}}"#,
        )
        .unwrap();
        let fresh_hits =
            search_external_dependencies_with_env(&ws, "FreshToken", &env, true).unwrap();
        assert_eq!(fresh_hits.len(), 1);
        assert_eq!(fresh_hits[0].origin, "fresh-kit@1.0.0");

        let _ = fs::remove_dir_all(&root);
    }
}
