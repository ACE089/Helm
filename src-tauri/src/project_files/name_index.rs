use super::{
    canonicalize_cwd, classify_entry_kind, to_posix_rel, ProjectFileError, WorkspaceFileEntry,
    MAX_SEARCH_RESULTS,
};
use crate::file_search::Search;
use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

struct IndexedEntry {
    file: WorkspaceFileEntry,
    lower: String,
    depth: usize,
}

struct Index {
    root: PathBuf,
    hidden: bool,
    created: Instant,
    stale: Arc<AtomicBool>,
    watcher: Option<RecommendedWatcher>,
    entries: Vec<IndexedEntry>,
}

static CACHE: Mutex<VecDeque<Arc<Index>>> = Mutex::new(VecDeque::new());

fn is_git_internal_path(path: &Path) -> bool {
    let mut saw_git_dir = false;
    for component in path.components() {
        if saw_git_dir {
            return true;
        }
        if matches!(component, Component::Normal(name) if name == ".git") {
            saw_git_dir = true;
        }
    }
    false
}

fn should_invalidate_index(event: &notify::Event) -> bool {
    if event.need_rescan() {
        return true;
    }
    if !event.paths.is_empty() && event.paths.iter().all(|p| is_git_internal_path(p)) {
        return false;
    }
    matches!(
        event.kind,
        EventKind::Create(_)
            | EventKind::Remove(_)
            | EventKind::Modify(notify::event::ModifyKind::Name(_))
            | EventKind::Any
    ) || event
        .paths
        .iter()
        .any(|p| p.ends_with(".gitignore") || p.ends_with(".ignore"))
}

fn watch(root: &Path, stale: Arc<AtomicBool>) -> Option<RecommendedWatcher> {
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        if event.map_or(true, |event| should_invalidate_index(&event)) {
            stale.store(true, Ordering::Relaxed);
        }
    })
    .ok()?;
    watcher.watch(root, RecursiveMode::Recursive).ok()?;
    Some(watcher)
}

fn index_for(root: &Path, hidden: bool, search: &Search) -> Option<Arc<Index>> {
    if search.cancelled() {
        return None;
    }
    {
        let mut indexes = CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(i) = indexes
            .iter()
            .position(|idx| idx.root == root && idx.hidden == hidden)
        {
            let hit = indexes.remove(i)?;
            let ttl = if hit.watcher.is_some() { 120 } else { 5 };
            if !hit.stale.load(Ordering::Relaxed)
                && hit.created.elapsed() < Duration::from_secs(ttl)
            {
                indexes.push_front(hit.clone());
                return Some(hit);
            }
        }
    }
    let stale = Arc::new(AtomicBool::new(false));
    let watcher = watch(root, stale.clone());
    let walker = ignore::WalkBuilder::new(root)
        .standard_filters(true)
        .hidden(!hidden)
        .filter_entry(|entry| entry.depth() == 0 || entry.file_name().to_str() != Some(".git"))
        .build();
    let mut entries = Vec::new();
    for entry in walker {
        if search.cancelled() {
            return None;
        }
        let Ok(entry) = entry else {
            continue;
        };
        if entry.depth() == 0 {
            continue;
        }
        let Some(ft) = entry.file_type() else {
            continue;
        };
        let Some((is_dir, _)) = classify_entry_kind(entry.path(), &ft, root, false) else {
            continue;
        };
        let Ok(rel) = entry.path().strip_prefix(root) else {
            continue;
        };
        let path = to_posix_rel(rel);
        let name = entry.file_name().to_string_lossy().into_owned();
        entries.push(IndexedEntry {
            lower: path.to_lowercase(),
            depth: entry.depth() - 1,
            file: WorkspaceFileEntry {
                name,
                is_dir,
                size: None,
                is_hidden: path.split('/').any(|seg| seg.starts_with('.')),
                path,
            },
        });
    }
    let idx = Arc::new(Index {
        root: root.to_owned(),
        hidden,
        created: Instant::now(),
        stale,
        watcher,
        entries,
    });
    if !search.cancelled() && !idx.stale.load(Ordering::Relaxed) {
        let mut indexes = CACHE.lock().unwrap_or_else(|e| e.into_inner());
        indexes.retain(|i| i.root != root || i.hidden != hidden);
        indexes.push_front(idx.clone());
        indexes.truncate(3);
    }
    Some(idx)
}

// Only inspect normal workspace-relative ancestors. A worktree's .git may be a file.
fn current_repo(root: &Path, path: &str) -> Option<String> {
    if root.join(".git").exists() {
        return None;
    }
    let mut dir = PathBuf::new();
    for component in Path::new(path).parent()?.components().take(2) {
        let Component::Normal(name) = component else {
            return None;
        };
        dir.push(name);
        if root.join(&dir).join(".git").exists() {
            return Some(format!("{}/", to_posix_rel(&dir)));
        }
    }
    None
}

pub fn search_workspace_files(
    cwd: &Path,
    query: &str,
    show_hidden: bool,
    search: &Search,
    recent: Option<&[String]>,
    changed: &[String],
) -> Result<Vec<WorkspaceFileEntry>, ProjectFileError> {
    let root = canonicalize_cwd(cwd)?;
    let picker = recent.is_some();
    let Some(index) = index_for(&root, show_hidden, search) else {
        return Ok(vec![]);
    };
    let raw = query.trim();
    let needle = raw.to_lowercase();
    let allow_camel = raw.len() >= 2 && raw.is_ascii() && !raw.contains(['/', '\\', '.']);
    let mut priority = HashMap::new();
    let recent = recent.unwrap_or_default();
    for (i, path) in recent.iter().chain(changed).enumerate() {
        priority.entry(path.as_str()).or_insert(i);
    }
    let repo = recent
        .iter()
        .chain(changed)
        .find_map(|p| current_repo(&root, p));
    let mut matches = Vec::new();
    for entry in &index.entries {
        if search.cancelled() {
            return Ok(vec![]);
        }
        if picker && entry.file.is_dir {
            continue;
        }
        let name = entry.lower.rsplit('/').next().unwrap_or_default();
        let tier = if needle.is_empty() || name == needle || entry.lower == needle {
            0
        } else if name.starts_with(&needle) {
            1
        } else if name.contains(&needle) {
            2
        } else if entry.lower.contains(&needle) {
            3
        } else if allow_camel
            && !entry.file.is_dir
            && crate::external_deps::matches_camel_case(
                entry
                    .file
                    .name
                    .rsplit_once('.')
                    .map_or(&entry.file.name, |(stem, _)| stem),
                raw,
            )
        {
            4
        } else {
            continue;
        };
        let rank = priority
            .get(entry.file.path.as_str())
            .copied()
            .unwrap_or(usize::MAX);
        let other_repo = repo
            .as_ref()
            .is_some_and(|dir| !entry.file.path.starts_with(dir));
        matches.push((
            (
                rank,
                tier,
                other_repo,
                entry.file.is_dir,
                entry.depth,
                &entry.lower,
            ),
            &entry.file,
        ));
    }
    if matches.len() > MAX_SEARCH_RESULTS {
        matches.select_nth_unstable_by_key(MAX_SEARCH_RESULTS, |m| m.0);
        matches.truncate(MAX_SEARCH_RESULTS);
    }
    matches.sort_unstable_by_key(|m| m.0);
    let mut results = Vec::with_capacity(matches.len());
    for (_, file) in matches {
        if search.cancelled() {
            return Ok(vec![]);
        }
        let mut result = file.clone();
        if !result.is_dir {
            let Ok(meta) = fs::metadata(root.join(&file.path)) else {
                continue;
            };
            result.size = Some(meta.len());
        }
        results.push(result);
    }
    Ok(results)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reuses_a_finished_index_and_rebuilds_after_invalidation() {
        let root = super::super::tests::temp_workspace("index-reuse");
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::write(root.join("App.ts"), "").unwrap();
        let root = fs::canonicalize(root).unwrap();
        let search = Search::default();
        let initial = index_for(&root, false, &search).unwrap();
        let cached = index_for(&root, false, &search).unwrap();
        assert!(Arc::ptr_eq(&initial, &cached));
        assert_eq!(cached.entries.len(), 1);
        fs::write(root.join("AppMore.ts"), "").unwrap();
        initial.stale.store(true, Ordering::Relaxed);
        let refreshed = index_for(&root, false, &search).unwrap();
        assert_eq!(refreshed.entries.len(), 2);
        assert!(!Arc::ptr_eq(&initial, &refreshed));
        assert_eq!(current_repo(&root, "src/App.ts"), None);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn git_internal_events_do_not_invalidate_cached_index() {
        let lock_event = notify::Event {
            kind: EventKind::Create(notify::event::CreateKind::File),
            paths: vec![PathBuf::from("/workspace/repo-a/.git/index.lock")],
            attrs: Default::default(),
        };
        assert!(!should_invalidate_index(&lock_event));

        let gitignore_event = notify::Event {
            kind: EventKind::Modify(notify::event::ModifyKind::Data(
                notify::event::DataChange::Content,
            )),
            paths: vec![PathBuf::from("/workspace/repo-a/.gitignore")],
            attrs: Default::default(),
        };
        assert!(should_invalidate_index(&gitignore_event));

        let source_event = notify::Event {
            kind: EventKind::Create(notify::event::CreateKind::File),
            paths: vec![PathBuf::from("/workspace/repo-a/src/New.ts")],
            attrs: Default::default(),
        };
        assert!(should_invalidate_index(&source_event));
    }

    #[test]
    fn multi_repo_detects_current_repo_even_when_root_file_is_most_recent() {
        let root = super::super::tests::temp_workspace("multi-repo-root-recent");
        fs::create_dir_all(root.join("repo-a/.git")).unwrap();
        fs::create_dir_all(root.join("repo-b/.git")).unwrap();
        fs::write(root.join("README.md"), "").unwrap();
        fs::write(root.join("repo-a/App.ts"), "").unwrap();
        fs::write(root.join("repo-b/App.ts"), "").unwrap();
        fs::write(root.join("repo-b/Other.ts"), "").unwrap();
        let recent = ["README.md".into(), "repo-b/Other.ts".into()];
        let hits = search_workspace_files(
            &root,
            "App.ts",
            false,
            &Search::default(),
            Some(&recent),
            &[],
        )
        .unwrap();
        assert_eq!(hits[0].path, "repo-b/App.ts");
        assert_eq!(hits[1].path, "repo-a/App.ts");
        fs::remove_dir_all(&root).unwrap();
    }
}
