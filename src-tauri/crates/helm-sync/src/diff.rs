//! Bidirectional 3-way diff classifier, preview generator, and conflict resolver
//! implementing V4 §2.2 rules symmetrically for `SyncDirection::ToLocal` and
//! `SyncDirection::ToRemote`.
//!
//! Invariants:
//! - Compares Local `L`, Common Baseline `B`, and Remote `R` by content SHA-256
//!   and executable bit — NEVER uses mtime to break ties.
//! - Without a verifiable common baseline `B`, forbids automatic overwrite or delete.
//! - Blocks background writes / transfer apply while `activeWriteRunId` or `inputPinned`
//!   is active.
//! - Separates `taskDiff`, `commitDiff`, and `pushDiff` accounting.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::PathBuf;

use helm_core::protocol::{
    CoreError, GitBundlePlan, ManifestEntry, ManifestEntryKind, RepoId, RunId, SnapshotId,
    SyncBaseline, SyncComparison, SyncConflictResolution, SyncDiffBreakdown, SyncDiffItem,
    SyncDiffKind, SyncDirection, SyncItemSelection, SyncPreviewResult, SyncResolutionAction,
    SyncResolveConflictRequest, WorkspaceCopyId,
};

use crate::manifest::{compute_revision, is_binary_bytes, ExclusionKind, ScannedManifest};
use crate::merge3::merge_three_way;
use crate::snapshot::FileSnapshotLedger;

const MAX_INLINE_TEXT_BYTES: usize = 512 * 1024;

/// Abstraction for fetching file contents for `L`, `R`, and `B` during comparison.
pub trait BlobReader: Send + Sync {
    fn read_file(&self, rel_path: &str, entry: &ManifestEntry) -> Result<Option<Vec<u8>>, CoreError>;
}

/// Reads directly from a local filesystem directory.
pub struct FsBlobReader {
    root: PathBuf,
}

impl FsBlobReader {
    pub fn new(root: PathBuf) -> Self {
        Self { root }
    }
}

impl BlobReader for FsBlobReader {
    fn read_file(&self, rel_path: &str, entry: &ManifestEntry) -> Result<Option<Vec<u8>>, CoreError> {
        if entry.kind != ManifestEntryKind::File {
            return Ok(entry
                .symlink_target
                .as_deref()
                .map(|s| s.as_bytes().to_vec()));
        }
        let path = self.root.join(rel_path);
        match fs::read(&path) {
            Ok(b) => Ok(Some(b)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(CoreError::io(format!("读取文件 {rel_path} 失败：{e}"))),
        }
    }
}

/// Reads baseline `B` or remote snapshot blobs from a `FileSnapshotLedger`.
pub struct LedgerBlobReader<'a> {
    ledger: &'a FileSnapshotLedger,
}

impl<'a> LedgerBlobReader<'a> {
    pub fn new(ledger: &'a FileSnapshotLedger) -> Self {
        Self { ledger }
    }
}

impl BlobReader for LedgerBlobReader<'_> {
    fn read_file(&self, _rel_path: &str, entry: &ManifestEntry) -> Result<Option<Vec<u8>>, CoreError> {
        if entry.kind != ManifestEntryKind::File {
            return Ok(entry
                .symlink_target
                .as_deref()
                .map(|s| s.as_bytes().to_vec()));
        }
        let Some(sha) = entry.sha256.as_deref() else {
            return Ok(None);
        };
        self.ledger.read_blob(sha)
    }
}

/// In-memory blob map (used by Mac orchestrator for remote blobs fetched over SSH RPC).
#[derive(Default)]
pub struct MemoryBlobReader {
    by_path: HashMap<String, Vec<u8>>,
    by_sha: HashMap<String, Vec<u8>>,
}

impl MemoryBlobReader {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn insert_path(&mut self, rel_path: impl Into<String>, bytes: Vec<u8>) {
        self.by_path.insert(rel_path.into(), bytes);
    }

    pub fn insert_sha(&mut self, sha256: impl Into<String>, bytes: Vec<u8>) {
        self.by_sha.insert(sha256.into(), bytes);
    }
}

impl BlobReader for MemoryBlobReader {
    fn read_file(&self, rel_path: &str, entry: &ManifestEntry) -> Result<Option<Vec<u8>>, CoreError> {
        if let Some(b) = self.by_path.get(rel_path) {
            return Ok(Some(b.clone()));
        }
        if let Some(sha) = entry.sha256.as_deref() {
            if let Some(b) = self.by_sha.get(sha) {
                return Ok(Some(b.clone()));
            }
        }
        Ok(None)
    }
}

pub struct RepoCompareInput<'a> {
    pub repo_id: RepoId,
    pub repo_name: String,
    pub repo_rel_path: String,
    pub local_manifest: &'a ScannedManifest,
    pub remote_manifest: &'a ScannedManifest,
    pub baseline: Option<&'a SyncBaseline>,
    pub local_blobs: &'a dyn BlobReader,
    pub remote_blobs: &'a dyn BlobReader,
    pub base_blobs: &'a dyn BlobReader,
}

#[derive(Debug, Clone)]
pub struct CompareOptions {
    pub workspace_copy_id: WorkspaceCopyId,
    pub direction: SyncDirection,
    pub baseline_snapshot_id: Option<SnapshotId>,
    pub baseline_label: Option<String>,
    pub active_write_run_id: Option<RunId>,
    pub input_pinned: bool,
    pub task_diff: Option<SyncDiffBreakdown>,
    pub commit_diff: Option<SyncDiffBreakdown>,
    pub push_diff: Option<SyncDiffBreakdown>,
    pub bundle_plans: Vec<GitBundlePlan>,
    pub now_ms: u64,
}

fn entries_equal(a: Option<&ManifestEntry>, b: Option<&ManifestEntry>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(x), Some(y)) => {
            x.kind == y.kind
                && x.sha256 == y.sha256
                && x.executable == y.executable
                && x.symlink_target == y.symlink_target
        }
        _ => false,
    }
}

fn source_exists(direction: SyncDirection, local_exists: bool, remote_exists: bool) -> bool {
    match direction {
        SyncDirection::ToLocal => remote_exists,
        SyncDirection::ToRemote => local_exists,
    }
}

fn path_is_excluded(manifest: &ScannedManifest, rel_path: &str) -> bool {
    manifest.warnings.iter().any(|warning| {
        warning.rel_path == rel_path
            || rel_path
                .strip_prefix(&warning.rel_path)
                .is_some_and(|suffix| suffix.starts_with('/'))
    })
}

fn conflict_actions(
    direction: SyncDirection,
    local_exists: bool,
    remote_exists: bool,
    include_merged: bool,
    allow_missing_side: bool,
) -> Vec<SyncResolutionAction> {
    let mut actions = Vec::new();
    if local_exists || allow_missing_side {
        actions.push(SyncResolutionAction::KeepLocal);
    }
    if remote_exists || allow_missing_side {
        actions.push(SyncResolutionAction::KeepRemote);
    }
    if source_exists(direction, local_exists, remote_exists) {
        actions.push(SyncResolutionAction::SaveCopy);
    }
    if include_merged {
        actions.push(SyncResolutionAction::UseMerged);
    }
    actions.push(SyncResolutionAction::Skip);
    actions
}

fn read_text_if_small(
    reader: &dyn BlobReader,
    rel_path: &str,
    entry: Option<&ManifestEntry>,
) -> Result<(Option<String>, bool), CoreError> {
    let Some(entry) = entry else {
        return Ok((None, false));
    };
    if entry.kind != ManifestEntryKind::File {
        return Ok((entry.symlink_target.clone(), false));
    }
    if entry.size as usize > MAX_INLINE_TEXT_BYTES {
        return Ok((None, true));
    }
    let Some(bytes) = reader.read_file(rel_path, entry)? else {
        return Ok((None, false));
    };
    if is_binary_bytes(&bytes) {
        return Ok((None, true));
    }
    match String::from_utf8(bytes) {
        Ok(s) => Ok((Some(s), false)),
        Err(_) => Ok((None, true)),
    }
}

fn count_line_delta(from: Option<&str>, to: Option<&str>) -> (u64, u64) {
    let a: Vec<&str> = from.map(|s| s.lines().collect()).unwrap_or_default();
    let b: Vec<&str> = to.map(|s| s.lines().collect()).unwrap_or_default();
    let set_a: HashSet<&str> = a.iter().copied().collect();
    let set_b: HashSet<&str> = b.iter().copied().collect();
    let add = b.iter().filter(|l| !set_a.contains(**l)).count() as u64;
    let del = a.iter().filter(|l| !set_b.contains(**l)).count() as u64;
    (add, del)
}

/// Detects cross-side case collisions (e.g. `Readme.md` on Linux vs `README.md` on macOS)
/// and intra-manifest collisions.
fn detect_case_collision_paths(
    local: &BTreeMap<String, ManifestEntry>,
    remote: &BTreeMap<String, ManifestEntry>,
) -> HashSet<String> {
    let mut by_lower: HashMap<String, BTreeSet<String>> = HashMap::new();
    for p in local.keys().chain(remote.keys()) {
        by_lower
            .entry(p.to_ascii_lowercase())
            .or_default()
            .insert(p.clone());
    }
    let mut colliding = HashSet::new();
    for (_, variants) in by_lower {
        if variants.len() > 1 {
            colliding.extend(variants);
        }
    }
    colliding
}

/// Detects ambiguous renames relative to baseline `B`:
/// a deleted base path whose SHA-256 matches >= 2 newly added paths on one side, OR
/// a base path moved to two different destinations on local vs remote.
fn detect_ambiguous_renames(
    base: &BTreeMap<String, ManifestEntry>,
    local: &BTreeMap<String, ManifestEntry>,
    remote: &BTreeMap<String, ManifestEntry>,
) -> HashMap<String, String> {
    let mut ambiguous: HashMap<String, String> = HashMap::new();

    // Map sha -> deleted base paths
    let mut deleted_on_local: HashMap<&str, Vec<&str>> = HashMap::new();
    let mut deleted_on_remote: HashMap<&str, Vec<&str>> = HashMap::new();
    for (p, b) in base {
        let Some(sha) = b.sha256.as_deref() else {
            continue;
        };
        if !local.contains_key(p) {
            deleted_on_local.entry(sha).or_default().push(p.as_str());
        }
        if !remote.contains_key(p) {
            deleted_on_remote.entry(sha).or_default().push(p.as_str());
        }
    }

    let mut added_on_local: HashMap<&str, Vec<&str>> = HashMap::new();
    for (p, l) in local {
        if !base.contains_key(p) {
            if let Some(sha) = l.sha256.as_deref() {
                added_on_local.entry(sha).or_default().push(p.as_str());
            }
        }
    }
    let mut added_on_remote: HashMap<&str, Vec<&str>> = HashMap::new();
    for (p, r) in remote {
        if !base.contains_key(p) {
            if let Some(sha) = r.sha256.as_deref() {
                added_on_remote.entry(sha).or_default().push(p.as_str());
            }
        }
    }

    // 1. One base path renamed to different target names on local vs remote.
    for (p, b) in base {
        let Some(sha) = b.sha256.as_deref() else {
            continue;
        };
        if !local.contains_key(p) && !remote.contains_key(p) {
            if let (Some(l_adds), Some(r_adds)) =
                (added_on_local.get(sha), added_on_remote.get(sha))
            {
                if l_adds != r_adds {
                    ambiguous.insert(
                        p.clone(),
                        format!(
                            "基线文件 {p} 在本机与服务器被重命名到不同路径（本机：{}；服务器：{}）",
                            l_adds.join(", "),
                            r_adds.join(", ")
                        ),
                    );
                    for np in l_adds.iter().chain(r_adds.iter()) {
                        ambiguous.insert(
                            (*np).to_owned(),
                            format!("疑似与基线文件 {p} 存在重命名冲突"),
                        );
                    }
                }
            }
        }
    }

    // 2. Deleted base path duplicated into >=2 new paths on one side.
    for (sha, dels) in &deleted_on_remote {
        if let Some(adds) = added_on_remote.get(sha) {
            if adds.len() > 1 || dels.len() > 1 {
                for p in dels.iter().chain(adds.iter()) {
                    ambiguous
                        .entry((*p).to_owned())
                        .or_insert_with(|| "检测到一对多或多对一重命名，需人工确认".to_owned());
                }
            }
        }
    }
    for (sha, dels) in &deleted_on_local {
        if let Some(adds) = added_on_local.get(sha) {
            if adds.len() > 1 || dels.len() > 1 {
                for p in dels.iter().chain(adds.iter()) {
                    ambiguous
                        .entry((*p).to_owned())
                        .or_insert_with(|| "检测到一对多或多对一重命名，需人工确认".to_owned());
                }
            }
        }
    }

    ambiguous
}

/// Computes a full bidirectional `SyncComparison` across one or more repos.
pub fn compare_workspace(
    repos: &[RepoCompareInput<'_>],
    opts: &CompareOptions,
) -> Result<SyncComparison, CoreError> {
    let mut items: Vec<SyncDiffItem> = Vec::new();
    let mut excluded_count: u32 = 0;
    let mut excluded_categories: BTreeSet<String> = BTreeSet::new();
    let mut excluded_warnings: Vec<String> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();

    let has_common_baseline = !repos.is_empty() && repos.iter().all(|r| r.baseline.is_some());
    if !has_common_baseline {
        warnings.push(
            "首次关联缺少可验证的共同基线，已禁止自动覆盖或删除；请逐项显式选择保留方向或另存副本"
                .to_owned(),
        );
    }

    let active_write_blocked = opts.active_write_run_id.is_some() || opts.input_pinned;
    if active_write_blocked {
        warnings.push(
            "远端任务正在写入或输入已锁定，不能向活动任务副本注入文件；请等待任务停止或另开副本"
                .to_owned(),
        );
    }

    let mut local_rev_entries: BTreeMap<String, ManifestEntry> = BTreeMap::new();
    let mut remote_rev_entries: BTreeMap<String, ManifestEntry> = BTreeMap::new();
    let mut inferred_changed_files = 0u32;
    let mut inferred_additions = 0u64;
    let mut inferred_deletions = 0u64;

    for repo in repos {
        excluded_count += repo.local_manifest.excluded_count + repo.remote_manifest.excluded_count;
        for c in &repo.local_manifest.excluded_categories {
            excluded_categories.insert(c.clone());
        }
        for c in &repo.remote_manifest.excluded_categories {
            excluded_categories.insert(c.clone());
        }
        for w in &repo.local_manifest.warnings {
            if w.kind != ExclusionKind::Ignored {
                excluded_warnings.push(format!("[本机/{}] {}: {}", repo.repo_name, w.rel_path, w.detail));
            }
        }
        for w in &repo.remote_manifest.warnings {
            if w.kind != ExclusionKind::Ignored {
                excluded_warnings.push(format!("[服务器/{}] {}: {}", repo.repo_name, w.rel_path, w.detail));
            }
        }

        for (k, v) in &repo.local_manifest.entries {
            local_rev_entries.insert(format!("{}:{}", repo.repo_id, k), v.clone());
        }
        for (k, v) in &repo.remote_manifest.entries {
            remote_rev_entries.insert(format!("{}:{}", repo.repo_id, k), v.clone());
        }

        let base_map: BTreeMap<String, ManifestEntry> = repo
            .baseline
            .map(|b| {
                b.entries
                    .iter()
                    .map(|e| (e.rel_path.clone(), e.clone()))
                    .collect()
            })
            .unwrap_or_default();

        let case_collisions = detect_case_collision_paths(
            &repo.local_manifest.entries,
            &repo.remote_manifest.entries,
        );
        let ambiguous_renames = if repo.baseline.is_some() {
            detect_ambiguous_renames(
                &base_map,
                &repo.local_manifest.entries,
                &repo.remote_manifest.entries,
            )
        } else {
            HashMap::new()
        };

        let mut all_paths: BTreeSet<&str> = BTreeSet::new();
        for p in base_map.keys() {
            all_paths.insert(p.as_str());
        }
        for p in repo.local_manifest.entries.keys() {
            all_paths.insert(p.as_str());
        }
        for p in repo.remote_manifest.entries.keys() {
            all_paths.insert(p.as_str());
        }

        for rel_path in all_paths {
            let b = base_map.get(rel_path);
            let l = repo.local_manifest.entries.get(rel_path);
            let r = repo.remote_manifest.entries.get(rel_path);

            // An omitted path can be a scanner exclusion (for example a gitignored
            // directory or an unsupported file), not a deletion. Keep it out of the
            // diff until both scans can represent it again.
            if (l.is_none() && path_is_excluded(repo.local_manifest, rel_path))
                || (r.is_none() && path_is_excluded(repo.remote_manifest, rel_path))
            {
                continue;
            }

            let item_id = format!("{}:{}", repo.repo_id.as_str(), rel_path);

            // Both sides identical (including both absent) -> Identical, skip transfer,
            // EXCEPT when the absent path is part of an ambiguous rename conflict.
            if entries_equal(l, r) {
                if l.is_none() {
                    if let Some(rename_warn) = ambiguous_renames.get(rel_path) {
                        let (base_text, base_bin) = read_text_if_small(repo.base_blobs, rel_path, b)?;
                        items.push(SyncDiffItem {
                            item_id,
                            repo_id: repo.repo_id.clone(),
                            repo_name: repo.repo_name.clone(),
                            repo_rel_path: repo.repo_rel_path.clone(),
                            rel_path: rel_path.to_owned(),
                            old_path: None,
                            kind: SyncDiffKind::AmbiguousRename,
                            is_binary: base_bin,
                            is_delete: false,
                            local_exists: false,
                            remote_exists: false,
                            base_exists: b.is_some(),
                            local_size_bytes: None,
                            remote_size_bytes: None,
                            additions: Some(0),
                            deletions: Some(0),
                            recommended_action: SyncResolutionAction::Skip,
                            available_actions: conflict_actions(
                                opts.direction,
                                l.is_some(),
                                r.is_some(),
                                false,
                                repo.baseline.is_some(),
                            ),
                            base_content: base_text,
                            local_content: None,
                            remote_content: None,
                            merged_preview: None,
                            conflict_markers: None,
                            warning: Some(rename_warn.clone()),
                        });
                    }
                    continue;
                }
                items.push(SyncDiffItem {
                    item_id,
                    repo_id: repo.repo_id.clone(),
                    repo_name: repo.repo_name.clone(),
                    repo_rel_path: repo.repo_rel_path.clone(),
                    rel_path: rel_path.to_owned(),
                    old_path: None,
                    kind: SyncDiffKind::Identical,
                    is_binary: false,
                    is_delete: false,
                    local_exists: true,
                    remote_exists: true,
                    base_exists: b.is_some(),
                    local_size_bytes: l.map(|e| e.size),
                    remote_size_bytes: r.map(|e| e.size),
                    additions: Some(0),
                    deletions: Some(0),
                    recommended_action: SyncResolutionAction::Skip,
                    available_actions: vec![SyncResolutionAction::Skip],
                    base_content: None,
                    local_content: None,
                    remote_content: None,
                    merged_preview: None,
                    conflict_markers: None,
                    warning: None,
                });
                continue;
            }

            // Read contents lazily for changed paths.
            let (base_text, base_bin) = read_text_if_small(repo.base_blobs, rel_path, b)?;
            let (local_text, local_bin) = read_text_if_small(repo.local_blobs, rel_path, l)?;
            let (remote_text, remote_bin) = read_text_if_small(repo.remote_blobs, rel_path, r)?;
            let is_binary = base_bin || local_bin || remote_bin;

            let (additions, deletions) = match opts.direction {
                SyncDirection::ToLocal => {
                    count_line_delta(local_text.as_deref(), remote_text.as_deref())
                }
                SyncDirection::ToRemote => {
                    count_line_delta(remote_text.as_deref(), local_text.as_deref())
                }
            };
            inferred_changed_files += 1;
            inferred_additions += additions;
            inferred_deletions += deletions;

            // Special structural conflicts take precedence.
            if case_collisions.contains(rel_path) {
                items.push(SyncDiffItem {
                    item_id,
                    repo_id: repo.repo_id.clone(),
                    repo_name: repo.repo_name.clone(),
                    repo_rel_path: repo.repo_rel_path.clone(),
                    rel_path: rel_path.to_owned(),
                    old_path: None,
                    kind: SyncDiffKind::CaseCollision,
                    is_binary,
                    is_delete: false,
                    local_exists: l.is_some(),
                    remote_exists: r.is_some(),
                    base_exists: b.is_some(),
                    local_size_bytes: l.map(|e| e.size),
                    remote_size_bytes: r.map(|e| e.size),
                    additions: Some(additions),
                    deletions: Some(deletions),
                    recommended_action: SyncResolutionAction::Skip,
                    available_actions: conflict_actions(
                        opts.direction,
                        l.is_some(),
                        r.is_some(),
                        false,
                        repo.baseline.is_some(),
                    ),
                    base_content: base_text,
                    local_content: local_text,
                    remote_content: remote_text,
                    merged_preview: None,
                    conflict_markers: None,
                    warning: Some("检测到路径大小写碰撞，需人工确认目标路径".to_owned()),
                });
                continue;
            }

            if let Some(rename_warn) = ambiguous_renames.get(rel_path) {
                items.push(SyncDiffItem {
                    item_id,
                    repo_id: repo.repo_id.clone(),
                    repo_name: repo.repo_name.clone(),
                    repo_rel_path: repo.repo_rel_path.clone(),
                    rel_path: rel_path.to_owned(),
                    old_path: None,
                    kind: SyncDiffKind::AmbiguousRename,
                    is_binary,
                    is_delete: false,
                    local_exists: l.is_some(),
                    remote_exists: r.is_some(),
                    base_exists: b.is_some(),
                    local_size_bytes: l.map(|e| e.size),
                    remote_size_bytes: r.map(|e| e.size),
                    additions: Some(additions),
                    deletions: Some(deletions),
                    recommended_action: SyncResolutionAction::Skip,
                    available_actions: conflict_actions(
                        opts.direction,
                        l.is_some(),
                        r.is_some(),
                        false,
                        repo.baseline.is_some(),
                    ),
                    base_content: base_text,
                    local_content: local_text,
                    remote_content: remote_text,
                    merged_preview: None,
                    conflict_markers: None,
                    warning: Some(rename_warn.clone()),
                });
                continue;
            }

            // No verifiable common baseline B (§2.1 / §2.2): NEVER auto-delete or auto-overwrite.
            if repo.baseline.is_none() {
                let (kind, warning) = match (l, r) {
                    (Some(_), Some(_)) if is_binary => (
                        SyncDiffKind::BinaryConflict,
                        "缺少共同基线，二进制文件差异需人工选择",
                    ),
                    (Some(_), Some(_)) => (
                        SyncDiffKind::TextConflict,
                        "缺少共同基线，两端均存在且内容不同，需人工决定保留或另存副本",
                    ),
                    (Some(_), None) => (
                        SyncDiffKind::LocalOnly,
                        "仅本机存在（无共同基线，禁止自动删除）",
                    ),
                    (None, Some(_)) => (
                        SyncDiffKind::ServerOnly,
                        "仅服务器存在（无共同基线，禁止自动删除）",
                    ),
                    (None, None) => continue,
                };
                // With no baseline, only an existing side can be selected. Choosing
                // a missing side would turn an unknown path into an unintended delete.
                let mut actions = vec![SyncResolutionAction::Skip];
                if l.is_some() {
                    actions.push(SyncResolutionAction::KeepLocal);
                }
                if r.is_some() {
                    actions.push(SyncResolutionAction::KeepRemote);
                }
                if source_exists(opts.direction, l.is_some(), r.is_some()) {
                    actions.push(SyncResolutionAction::SaveCopy);
                }
                if matches!(kind, SyncDiffKind::TextConflict) {
                    actions.push(SyncResolutionAction::UseMerged);
                }
                items.push(SyncDiffItem {
                    item_id,
                    repo_id: repo.repo_id.clone(),
                    repo_name: repo.repo_name.clone(),
                    repo_rel_path: repo.repo_rel_path.clone(),
                    rel_path: rel_path.to_owned(),
                    old_path: None,
                    kind,
                    is_binary,
                    is_delete: false,
                    local_exists: l.is_some(),
                    remote_exists: r.is_some(),
                    base_exists: false,
                    local_size_bytes: l.map(|e| e.size),
                    remote_size_bytes: r.map(|e| e.size),
                    additions: Some(additions),
                    deletions: Some(deletions),
                    // Never auto-preselect overwrite/delete without a baseline!
                    recommended_action: SyncResolutionAction::Skip,
                    available_actions: actions,
                    base_content: None,
                    local_content: local_text,
                    remote_content: remote_text,
                    merged_preview: None,
                    conflict_markers: None,
                    warning: Some(warning.to_owned()),
                });
                continue;
            }

            // Standard 3-way classification against common baseline B.
            // Symmetric across SyncDirection::ToLocal (source=remote, target=local)
            // and SyncDirection::ToRemote (source=local, target=remote).
            let local_changed = !entries_equal(l, b);
            let remote_changed = !entries_equal(r, b);

            match (local_changed, remote_changed) {
                // Only server changed relative to B
                (false, true) => {
                    let is_delete = r.is_none();
                    let (recommended, actions) = match opts.direction {
                        SyncDirection::ToLocal => {
                            if is_delete {
                                // Deletions listed separately and require explicit confirmation (§2.2).
                                (
                                    SyncResolutionAction::ConfirmDelete,
                                    vec![
                                        SyncResolutionAction::ConfirmDelete,
                                        SyncResolutionAction::Skip,
                                        SyncResolutionAction::KeepLocal,
                                    ],
                                )
                            } else {
                                (
                                    SyncResolutionAction::Apply,
                                    vec![
                                        SyncResolutionAction::Apply,
                                        SyncResolutionAction::Skip,
                                        SyncResolutionAction::KeepLocal,
                                    ],
                                )
                            }
                        }
                        SyncDirection::ToRemote => {
                            // Sending local -> remote: preserve remote-only change, don't clobber!
                            (
                                SyncResolutionAction::Skip,
                                vec![
                                    SyncResolutionAction::Skip,
                                    SyncResolutionAction::KeepRemote,
                                    SyncResolutionAction::KeepLocal,
                                ],
                            )
                        }
                    };
                    items.push(SyncDiffItem {
                        item_id,
                        repo_id: repo.repo_id.clone(),
                        repo_name: repo.repo_name.clone(),
                        repo_rel_path: repo.repo_rel_path.clone(),
                        rel_path: rel_path.to_owned(),
                        old_path: None,
                        kind: SyncDiffKind::ServerOnly,
                        is_binary,
                        is_delete,
                        local_exists: l.is_some(),
                        remote_exists: r.is_some(),
                        base_exists: b.is_some(),
                        local_size_bytes: l.map(|e| e.size),
                        remote_size_bytes: r.map(|e| e.size),
                        additions: Some(additions),
                        deletions: Some(deletions),
                        recommended_action: recommended,
                        available_actions: actions,
                        base_content: base_text,
                        local_content: local_text,
                        remote_content: remote_text,
                        merged_preview: None,
                        conflict_markers: None,
                        warning: if is_delete {
                            Some("服务器已删除该文件，需单独勾选确认才会删除目标端文件".to_owned())
                        } else {
                            None
                        },
                    });
                }
                // Only local changed relative to B
                (true, false) => {
                    let is_delete = l.is_none();
                    let (recommended, actions) = match opts.direction {
                        SyncDirection::ToLocal => {
                            // Pulling remote -> local: preserve local-only change, don't clobber!
                            (
                                SyncResolutionAction::Skip,
                                vec![
                                    SyncResolutionAction::Skip,
                                    SyncResolutionAction::KeepLocal,
                                    SyncResolutionAction::KeepRemote,
                                ],
                            )
                        }
                        SyncDirection::ToRemote => {
                            if is_delete {
                                (
                                    SyncResolutionAction::ConfirmDelete,
                                    vec![
                                        SyncResolutionAction::ConfirmDelete,
                                        SyncResolutionAction::Skip,
                                        SyncResolutionAction::KeepRemote,
                                    ],
                                )
                            } else {
                                (
                                    SyncResolutionAction::Apply,
                                    vec![
                                        SyncResolutionAction::Apply,
                                        SyncResolutionAction::Skip,
                                        SyncResolutionAction::KeepRemote,
                                    ],
                                )
                            }
                        }
                    };
                    items.push(SyncDiffItem {
                        item_id,
                        repo_id: repo.repo_id.clone(),
                        repo_name: repo.repo_name.clone(),
                        repo_rel_path: repo.repo_rel_path.clone(),
                        rel_path: rel_path.to_owned(),
                        old_path: None,
                        kind: SyncDiffKind::LocalOnly,
                        is_binary,
                        is_delete,
                        local_exists: l.is_some(),
                        remote_exists: r.is_some(),
                        base_exists: b.is_some(),
                        local_size_bytes: l.map(|e| e.size),
                        remote_size_bytes: r.map(|e| e.size),
                        additions: Some(additions),
                        deletions: Some(deletions),
                        recommended_action: recommended,
                        available_actions: actions,
                        base_content: base_text,
                        local_content: local_text,
                        remote_content: remote_text,
                        merged_preview: None,
                        conflict_markers: None,
                        warning: if is_delete && opts.direction == SyncDirection::ToRemote {
                            Some("本机已删除该文件，需单独勾选确认才会删除服务器端文件".to_owned())
                        } else {
                            None
                        },
                    });
                }
                // Both sides changed relative to B -> classify delete/modify, binary, or 3-way text merge!
                (true, true) => {
                    if l.is_none() || r.is_none() {
                        items.push(SyncDiffItem {
                            item_id,
                            repo_id: repo.repo_id.clone(),
                            repo_name: repo.repo_name.clone(),
                            repo_rel_path: repo.repo_rel_path.clone(),
                            rel_path: rel_path.to_owned(),
                            old_path: None,
                            kind: SyncDiffKind::DeleteModifyConflict,
                            is_binary,
                            is_delete: false,
                            local_exists: l.is_some(),
                            remote_exists: r.is_some(),
                            base_exists: b.is_some(),
                            local_size_bytes: l.map(|e| e.size),
                            remote_size_bytes: r.map(|e| e.size),
                            additions: Some(additions),
                            deletions: Some(deletions),
                            recommended_action: SyncResolutionAction::Skip,
                            available_actions: conflict_actions(
                                opts.direction,
                                l.is_some(),
                                r.is_some(),
                                false,
                                true,
                            ),
                            base_content: base_text,
                            local_content: local_text,
                            remote_content: remote_text,
                            merged_preview: None,
                            conflict_markers: None,
                            warning: Some("一端删除而另一端修改了该文件，请选择保留方向或另存副本".to_owned()),
                        });
                        continue;
                    }

                    if is_binary {
                        items.push(SyncDiffItem {
                            item_id,
                            repo_id: repo.repo_id.clone(),
                            repo_name: repo.repo_name.clone(),
                            repo_rel_path: repo.repo_rel_path.clone(),
                            rel_path: rel_path.to_owned(),
                            old_path: None,
                            kind: SyncDiffKind::BinaryConflict,
                            is_binary: true,
                            is_delete: false,
                            local_exists: true,
                            remote_exists: true,
                            base_exists: b.is_some(),
                            local_size_bytes: l.map(|e| e.size),
                            remote_size_bytes: r.map(|e| e.size),
                            additions: None,
                            deletions: None,
                            recommended_action: SyncResolutionAction::Skip,
                            available_actions: conflict_actions(
                                opts.direction,
                                l.is_some(),
                                r.is_some(),
                                false,
                                true,
                            ),
                            base_content: None,
                            local_content: None,
                            remote_content: None,
                            merged_preview: None,
                            conflict_markers: None,
                            warning: Some("二进制文件两端均有改动，无法自动文本合并".to_owned()),
                        });
                        continue;
                    }

                    let b_str = base_text.as_deref().unwrap_or("");
                    let l_str = local_text.as_deref().unwrap_or("");
                    let r_str = remote_text.as_deref().unwrap_or("");
                    let merged = merge_three_way(b_str, l_str, r_str);

                    if merged.clean {
                        items.push(SyncDiffItem {
                            item_id,
                            repo_id: repo.repo_id.clone(),
                            repo_name: repo.repo_name.clone(),
                            repo_rel_path: repo.repo_rel_path.clone(),
                            rel_path: rel_path.to_owned(),
                            old_path: None,
                            kind: SyncDiffKind::AutoMergeable,
                            is_binary: false,
                            is_delete: false,
                            local_exists: true,
                            remote_exists: true,
                            base_exists: b.is_some(),
                            local_size_bytes: l.map(|e| e.size),
                            remote_size_bytes: r.map(|e| e.size),
                            additions: Some(additions),
                            deletions: Some(deletions),
                            recommended_action: SyncResolutionAction::UseMerged,
                            available_actions: conflict_actions(
                                opts.direction,
                                l.is_some(),
                                r.is_some(),
                                true,
                                true,
                            ),
                            base_content: base_text,
                            local_content: local_text,
                            remote_content: remote_text,
                            merged_preview: Some(merged.merged_text),
                            conflict_markers: None,
                            warning: Some("文本可无冲突合并，应用后建议重新运行测试验证".to_owned()),
                        });
                    } else {
                        items.push(SyncDiffItem {
                            item_id,
                            repo_id: repo.repo_id.clone(),
                            repo_name: repo.repo_name.clone(),
                            repo_rel_path: repo.repo_rel_path.clone(),
                            rel_path: rel_path.to_owned(),
                            old_path: None,
                            kind: SyncDiffKind::TextConflict,
                            is_binary: false,
                            is_delete: false,
                            local_exists: true,
                            remote_exists: true,
                            base_exists: b.is_some(),
                            local_size_bytes: l.map(|e| e.size),
                            remote_size_bytes: r.map(|e| e.size),
                            additions: Some(additions),
                            deletions: Some(deletions),
                            recommended_action: SyncResolutionAction::Skip,
                            available_actions: conflict_actions(
                                opts.direction,
                                l.is_some(),
                                r.is_some(),
                                true,
                                true,
                            ),
                            base_content: base_text,
                            local_content: local_text,
                            remote_content: remote_text,
                            merged_preview: None,
                            conflict_markers: merged.conflict_markers,
                            warning: Some(format!(
                                "两端修改了相同区域（{} 处冲突），请打开三栏合并或选择保留一侧",
                                merged.hunks.len()
                            )),
                        });
                    }
                }
                (false, false) => {
                    // Shouldn't happen because l != r already checked above, but handle safely.
                    continue;
                }
            }
        }
    }

    let local_revision = compute_revision(&local_rev_entries, None);
    let remote_revision = compute_revision(&remote_rev_entries, None);

    let default_task_diff = SyncDiffBreakdown {
        changed_files: inferred_changed_files,
        additions: inferred_additions,
        deletions: inferred_deletions,
        commit_count: None,
        label: "本次任务改动（相对起点快照 S）".to_owned(),
    };
    let default_commit_diff = SyncDiffBreakdown {
        changed_files: inferred_changed_files,
        additions: inferred_additions,
        deletions: inferred_deletions,
        commit_count: None,
        label: "本次提交范围（相对基线提交 A）".to_owned(),
    };
    let default_push_diff = SyncDiffBreakdown {
        changed_files: 0,
        additions: 0,
        deletions: 0,
        commit_count: Some(0),
        label: "准备推送范围（相对托管仓库基准）".to_owned(),
    };

    Ok(SyncComparison {
        workspace_copy_id: opts.workspace_copy_id.clone(),
        direction: opts.direction,
        baseline_snapshot_id: opts.baseline_snapshot_id.clone(),
        baseline_label: opts.baseline_label.clone(),
        has_common_baseline,
        compared_at_ms: opts.now_ms,
        local_revision,
        remote_revision,
        items,
        task_diff: opts.task_diff.clone().unwrap_or(default_task_diff),
        commit_diff: opts.commit_diff.clone().unwrap_or(default_commit_diff),
        push_diff: opts.push_diff.clone().unwrap_or(default_push_diff),
        bundle_plans: opts.bundle_plans.clone(),
        excluded_count,
        excluded_categories: excluded_categories.into_iter().collect(),
        excluded_warnings,
        active_write_blocked,
        warnings,
    })
}

/// Builds a read-only transfer preview from user selections before applying.
/// Enforces explicit delete confirmation (`ConfirmDelete`) and flags unresolved conflicts.
pub fn build_sync_preview(
    comparison: &SyncComparison,
    selections: &[SyncItemSelection],
) -> Result<SyncPreviewResult, CoreError> {
    let by_id: HashMap<&str, &SyncDiffItem> = comparison
        .items
        .iter()
        .map(|i| (i.item_id.as_str(), i))
        .collect();
    let sel_map: HashMap<&str, &SyncItemSelection> = selections
        .iter()
        .map(|s| (s.item_id.as_str(), s))
        .collect();

    let mut write_paths = Vec::new();
    let mut delete_paths = Vec::new();
    let mut save_copy_paths = Vec::new();
    let mut unresolved_conflicts = Vec::new();
    let mut estimated_bytes = 0u64;
    let mut warnings = comparison.warnings.clone();
    let mut seen_selections = HashSet::new();
    let mut planned_destinations: HashSet<(String, String)> = HashSet::new();

    for sel in selections {
        if !by_id.contains_key(sel.item_id.as_str()) {
            return Err(CoreError::bad_request(format!(
                "未找到待同步条目：{}",
                sel.item_id
            )));
        }
        if !seen_selections.insert(sel.item_id.as_str()) {
            return Err(CoreError::bad_request(format!(
                "同步条目重复选择：{}",
                sel.item_id
            )));
        }
    }

    for item in &comparison.items {
        let Some(sel) = sel_map.get(item.item_id.as_str()) else {
            // Unselected files are deliberately left alone. A partial handoff must
            // not be blocked by unrelated conflicts the user chose not to transfer.
            continue;
        };

        if !item.available_actions.contains(&sel.action) {
            return Err(CoreError::bad_request(format!(
                "文件 {} 不支持所选同步操作 {:?}",
                item.rel_path, sel.action
            )));
        }

        let target_is_local = comparison.direction == SyncDirection::ToLocal;
        let source_size = if target_is_local {
            item.remote_size_bytes.unwrap_or(0)
        } else {
            item.local_size_bytes.unwrap_or(0)
        };

        match sel.action {
            SyncResolutionAction::Skip => {}
            SyncResolutionAction::Apply => {
                if item.is_delete {
                    return Err(CoreError::bad_request(format!(
                        "删除文件 {} 必须使用 confirmDelete 显式确认",
                        item.rel_path
                    )));
                }
                if !source_exists(
                    comparison.direction,
                    item.local_exists,
                    item.remote_exists,
                ) {
                    return Err(CoreError::bad_request(format!(
                        "文件 {} 在同步来源端不存在，不能 apply",
                        item.rel_path
                    )));
                }
                let destination = (item.repo_id.as_str().to_owned(), item.rel_path.clone());
                if !planned_destinations.insert(destination) {
                    return Err(CoreError::bad_request(format!(
                        "文件 {} 在本次同步中被重复写入",
                        item.rel_path
                    )));
                }
                write_paths.push(item.rel_path.clone());
                estimated_bytes += source_size;
            }
            SyncResolutionAction::ConfirmDelete => {
                if !item.is_delete || !item.base_exists {
                    return Err(CoreError::bad_request(format!(
                        "文件 {} 没有可核实的基线删除，不能使用 confirmDelete",
                        item.rel_path
                    )));
                }
                let destination = (item.repo_id.as_str().to_owned(), item.rel_path.clone());
                if !planned_destinations.insert(destination) {
                    return Err(CoreError::bad_request(format!(
                        "文件 {} 在本次同步中被重复操作",
                        item.rel_path
                    )));
                }
                delete_paths.push(item.rel_path.clone());
            }
            SyncResolutionAction::KeepLocal => {
                if !target_is_local {
                    if item.local_exists {
                        let destination =
                            (item.repo_id.as_str().to_owned(), item.rel_path.clone());
                        if !planned_destinations.insert(destination) {
                            return Err(CoreError::bad_request(format!(
                                "文件 {} 在本次同步中被重复操作",
                                item.rel_path
                            )));
                        }
                        write_paths.push(item.rel_path.clone());
                        estimated_bytes += item.local_size_bytes.unwrap_or(0);
                    } else {
                        let destination =
                            (item.repo_id.as_str().to_owned(), item.rel_path.clone());
                        if !planned_destinations.insert(destination) {
                            return Err(CoreError::bad_request(format!(
                                "文件 {} 在本次同步中被重复操作",
                                item.rel_path
                            )));
                        }
                        delete_paths.push(item.rel_path.clone());
                    }
                }
            }
            SyncResolutionAction::KeepRemote => {
                if target_is_local {
                    if item.remote_exists {
                        let destination =
                            (item.repo_id.as_str().to_owned(), item.rel_path.clone());
                        if !planned_destinations.insert(destination) {
                            return Err(CoreError::bad_request(format!(
                                "文件 {} 在本次同步中被重复操作",
                                item.rel_path
                            )));
                        }
                        write_paths.push(item.rel_path.clone());
                        estimated_bytes += item.remote_size_bytes.unwrap_or(0);
                    } else {
                        let destination =
                            (item.repo_id.as_str().to_owned(), item.rel_path.clone());
                        if !planned_destinations.insert(destination) {
                            return Err(CoreError::bad_request(format!(
                                "文件 {} 在本次同步中被重复操作",
                                item.rel_path
                            )));
                        }
                        delete_paths.push(item.rel_path.clone());
                    }
                }
            }
            SyncResolutionAction::UseMerged => {
                let text = sel
                    .merged_text
                    .as_deref()
                    .or(item.merged_preview.as_deref())
                    .ok_or_else(|| {
                        CoreError::bad_request(format!("文件 {} 缺少合并结果内容", item.rel_path))
                    })?;
                if text.contains("<<<<<<< Local") && text.contains(">>>>>>> Remote") {
                    unresolved_conflicts.push(item.rel_path.clone());
                    warnings.push(format!("文件 {} 仍包含未清除的冲突标记", item.rel_path));
                } else {
                    let destination = (item.repo_id.as_str().to_owned(), item.rel_path.clone());
                    if !planned_destinations.insert(destination) {
                        return Err(CoreError::bad_request(format!(
                            "文件 {} 在本次同步中被重复操作",
                            item.rel_path
                        )));
                    }
                    write_paths.push(item.rel_path.clone());
                    estimated_bytes += text.len() as u64;
                }
            }
            SyncResolutionAction::SaveCopy => {
                if !source_exists(
                    comparison.direction,
                    item.local_exists,
                    item.remote_exists,
                ) {
                    return Err(CoreError::bad_request(format!(
                        "文件 {} 在同步来源端不存在，不能另存副本",
                        item.rel_path
                    )));
                }
                let copy_rel_path = save_copy_name(&item.rel_path, comparison.direction);
                let target_copy_exists = comparison.items.iter().any(|candidate| {
                    candidate.rel_path == copy_rel_path
                        && if target_is_local {
                            candidate.local_exists
                        } else {
                            candidate.remote_exists
                        }
                });
                if target_copy_exists {
                    return Err(CoreError::bad_request(format!(
                        "另存目标 {} 已存在，请先处理该文件或刷新预览",
                        copy_rel_path
                    )));
                }
                let destination = (item.repo_id.as_str().to_owned(), copy_rel_path.clone());
                if !planned_destinations.insert(destination) {
                    return Err(CoreError::bad_request(format!(
                        "另存目标 {} 在本次同步中被重复操作",
                        copy_rel_path
                    )));
                }
                save_copy_paths.push(copy_rel_path);
                estimated_bytes += source_size;
            }
        }
    }

    Ok(SyncPreviewResult {
        workspace_copy_id: comparison.workspace_copy_id.clone(),
        direction: comparison.direction,
        write_paths,
        delete_paths,
        save_copy_paths,
        unresolved_conflicts,
        estimated_bytes,
        will_create_restore_point: true,
        warnings,
    })
}

pub fn save_copy_name(rel_path: &str, direction: SyncDirection) -> String {
    let tag = match direction {
        SyncDirection::ToLocal => "remote-copy",
        SyncDirection::ToRemote => "local-copy",
    };
    match rel_path.rsplit_once('.') {
        Some((stem, ext)) if !stem.ends_with('/') && !ext.contains('/') => {
            format!("{stem}.{tag}.{ext}")
        }
        _ => format!("{rel_path}.{tag}"),
    }
}

/// Applies an explicit conflict resolution onto a `SyncDiffItem` after verifying
/// both ends' revisions have not drifted since comparison.
pub fn resolve_conflict_item(
    comparison: &SyncComparison,
    req: &SyncResolveConflictRequest,
) -> Result<SyncDiffItem, CoreError> {
    if comparison.local_revision != req.expected_local_revision
        || comparison.remote_revision != req.expected_remote_revision
    {
        return Err(CoreError::new(
            "stalePreview",
            "预览后文件已发生变化，请刷新对比结果后再解决冲突",
        ));
    }
    let mut item = comparison
        .items
        .iter()
        .find(|i| i.item_id == req.item_id)
        .cloned()
        .ok_or_else(|| CoreError::bad_request(format!("未找到冲突条目：{}", req.item_id)))?;

    match &req.resolution {
        SyncConflictResolution::KeepLocal => {
            item.recommended_action = SyncResolutionAction::KeepLocal;
            item.conflict_markers = None;
        }
        SyncConflictResolution::KeepRemote => {
            item.recommended_action = SyncResolutionAction::KeepRemote;
            item.conflict_markers = None;
        }
        SyncConflictResolution::SaveCopy => {
            item.recommended_action = SyncResolutionAction::SaveCopy;
            item.conflict_markers = None;
        }
        SyncConflictResolution::MergedText { text } => {
            if text.contains("<<<<<<< Local") && text.contains(">>>>>>> Remote") {
                return Err(CoreError::bad_request("合并文本仍包含冲突标记，请先完成编辑"));
            }
            item.merged_preview = Some(text.clone());
            item.recommended_action = SyncResolutionAction::UseMerged;
            item.conflict_markers = None;
            item.kind = SyncDiffKind::AutoMergeable;
        }
    }
    if !item.available_actions.contains(&item.recommended_action) {
        return Err(CoreError::bad_request(format!(
            "文件 {} 不支持所选冲突处理方式",
            item.rel_path
        )));
    }
    Ok(item)
}

#[cfg(test)]
mod tests {
    use super::*;
    use helm_core::headless_ops::sha256_hex;
    use helm_core::protocol::SnapshotId;
    use std::path::PathBuf;

    fn make_entry(rel: &str, bytes: &[u8]) -> ManifestEntry {
        ManifestEntry {
            rel_path: rel.to_owned(),
            kind: ManifestEntryKind::File,
            size: bytes.len() as u64,
            sha256: Some(sha256_hex(bytes)),
            executable: false,
            symlink_target: None,
            mtime_ms: 0,
        }
    }

    fn make_manifest(files: &[(&str, &[u8])]) -> (ScannedManifest, MemoryBlobReader) {
        let mut entries = BTreeMap::new();
        let mut reader = MemoryBlobReader::new();
        for (rel, bytes) in files {
            let entry = make_entry(rel, bytes);
            reader.insert_path(*rel, bytes.to_vec());
            reader.insert_sha(entry.sha256.clone().unwrap(), bytes.to_vec());
            entries.insert((*rel).to_owned(), entry);
        }
        let revision = compute_revision(&entries, None);
        (
            ScannedManifest {
                root: PathBuf::from("/virtual"),
                entries,
                excluded_count: 0,
                excluded_categories: Vec::new(),
                warnings: Vec::new(),
                revision,
            },
            reader,
        )
    }

    #[test]
    fn to_remote_direction_swaps_symmetry_and_preserves_remote_only_changes() {
        let (base_m, base_blobs) = make_manifest(&[
            ("keep_remote.txt", b"v1\n"),
            ("send_local.txt", b"v1\n"),
            ("local_del.txt", b"v1\n"),
            ("bin.dat", &[0, 1, 2, 3]),
        ]);
        let (local_m, local_blobs) = make_manifest(&[
            ("keep_remote.txt", b"v1\n"),
            ("send_local.txt", b"v2-local\n"),
            ("bin.dat", &[0, 1, 9, 9]),
        ]);
        let (remote_m, remote_blobs) = make_manifest(&[
            ("keep_remote.txt", b"v2-remote\n"),
            ("send_local.txt", b"v1\n"),
            ("local_del.txt", b"v1\n"),
            ("bin.dat", &[0, 7, 7, 7]),
        ]);

        let copy_id = WorkspaceCopyId::from("copy-sym");
        let repo_id = RepoId::from("orders");
        let baseline = SyncBaseline {
            snapshot_id: SnapshotId::from("s1"),
            workspace_copy_id: copy_id.clone(),
            repo_id: repo_id.clone(),
            captured_at_ms: 1,
            git_commit_oid: None,
            entries: base_m.entries.values().cloned().collect(),
        };

        let cmp = compare_workspace(
            &[RepoCompareInput {
                repo_id,
                repo_name: "orders".into(),
                repo_rel_path: ".".into(),
                local_manifest: &local_m,
                remote_manifest: &remote_m,
                baseline: Some(&baseline),
                local_blobs: &local_blobs,
                remote_blobs: &remote_blobs,
                base_blobs: &base_blobs,
            }],
            &CompareOptions {
                workspace_copy_id: copy_id,
                direction: SyncDirection::ToRemote,
                baseline_snapshot_id: Some(SnapshotId::from("s1")),
                baseline_label: Some("S1".into()),
                active_write_run_id: None,
                input_pinned: false,
                task_diff: None,
                commit_diff: None,
                push_diff: None,
                bundle_plans: Vec::new(),
                now_ms: 2,
            },
        )
        .unwrap();

        let by_path: HashMap<&str, _> = cmp.items.iter().map(|i| (i.rel_path.as_str(), i)).collect();
        // Sending ToRemote preserves ServerOnly changes (Skip), preselects LocalOnly (Apply),
        // flags local deletion for explicit confirmation, and marks binary conflict.
        assert_eq!(by_path["keep_remote.txt"].kind, SyncDiffKind::ServerOnly);
        assert_eq!(by_path["keep_remote.txt"].recommended_action, SyncResolutionAction::Skip);
        assert_eq!(by_path["send_local.txt"].kind, SyncDiffKind::LocalOnly);
        assert_eq!(by_path["send_local.txt"].recommended_action, SyncResolutionAction::Apply);
        assert_eq!(by_path["local_del.txt"].kind, SyncDiffKind::LocalOnly);
        assert!(by_path["local_del.txt"].is_delete);
        assert_eq!(
            by_path["local_del.txt"].recommended_action,
            SyncResolutionAction::ConfirmDelete
        );
        assert_eq!(by_path["bin.dat"].kind, SyncDiffKind::BinaryConflict);
        assert!(by_path["bin.dat"].is_binary);
    }

    #[test]
    fn detects_cross_side_case_collision_and_ambiguous_rename() {
        let (base_m, base_blobs) = make_manifest(&[("old.txt", b"unique payload\n")]);
        let (local_m, local_blobs) = make_manifest(&[
            ("renamed_local.txt", b"unique payload\n"),
            ("Readme.md", b"mac\n"),
        ]);
        let (remote_m, remote_blobs) = make_manifest(&[
            ("renamed_remote.txt", b"unique payload\n"),
            ("README.md", b"linux\n"),
        ]);

        let copy_id = WorkspaceCopyId::from("copy-edge");
        let repo_id = RepoId::from("docs");
        let baseline = SyncBaseline {
            snapshot_id: SnapshotId::from("s1"),
            workspace_copy_id: copy_id.clone(),
            repo_id: repo_id.clone(),
            captured_at_ms: 1,
            git_commit_oid: None,
            entries: base_m.entries.values().cloned().collect(),
        };

        let cmp = compare_workspace(
            &[RepoCompareInput {
                repo_id,
                repo_name: "docs".into(),
                repo_rel_path: ".".into(),
                local_manifest: &local_m,
                remote_manifest: &remote_m,
                baseline: Some(&baseline),
                local_blobs: &local_blobs,
                remote_blobs: &remote_blobs,
                base_blobs: &base_blobs,
            }],
            &CompareOptions {
                workspace_copy_id: copy_id,
                direction: SyncDirection::ToLocal,
                baseline_snapshot_id: Some(SnapshotId::from("s1")),
                baseline_label: Some("S1".into()),
                active_write_run_id: None,
                input_pinned: false,
                task_diff: None,
                commit_diff: None,
                push_diff: None,
                bundle_plans: Vec::new(),
                now_ms: 2,
            },
        )
        .unwrap();

        let by_path: HashMap<&str, _> = cmp.items.iter().map(|i| (i.rel_path.as_str(), i)).collect();
        assert_eq!(by_path["Readme.md"].kind, SyncDiffKind::CaseCollision);
        assert_eq!(by_path["README.md"].kind, SyncDiffKind::CaseCollision);
        assert_eq!(by_path["old.txt"].kind, SyncDiffKind::AmbiguousRename);
        assert_eq!(by_path["renamed_local.txt"].kind, SyncDiffKind::AmbiguousRename);
        assert_eq!(by_path["renamed_remote.txt"].kind, SyncDiffKind::AmbiguousRename);
    }

    #[test]
    fn no_baseline_single_side_selection_only_copies_existing_source() {
        let (local_m, local_blobs) = make_manifest(&[("local.txt", b"local draft\n")]);
        let (remote_m, remote_blobs) = make_manifest(&[("remote.txt", b"remote draft\n")]);
        let (_, empty_blobs) = make_manifest(&[]);
        let copy_id = WorkspaceCopyId::from("copy-first-sync");
        let repo_id = RepoId::from("docs");

        let to_remote = compare_workspace(
            &[RepoCompareInput {
                repo_id: repo_id.clone(),
                repo_name: "docs".into(),
                repo_rel_path: ".".into(),
                local_manifest: &local_m,
                remote_manifest: &remote_m,
                baseline: None,
                local_blobs: &local_blobs,
                remote_blobs: &remote_blobs,
                base_blobs: &empty_blobs,
            }],
            &CompareOptions {
                workspace_copy_id: copy_id.clone(),
                direction: SyncDirection::ToRemote,
                baseline_snapshot_id: None,
                baseline_label: None,
                active_write_run_id: None,
                input_pinned: false,
                task_diff: None,
                commit_diff: None,
                push_diff: None,
                bundle_plans: Vec::new(),
                now_ms: 3,
            },
        )
        .unwrap();
        let local_item = to_remote
            .items
            .iter()
            .find(|item| item.rel_path == "local.txt")
            .unwrap();
        assert!(local_item.available_actions.contains(&SyncResolutionAction::KeepLocal));
        assert!(!local_item.available_actions.contains(&SyncResolutionAction::Apply));
        let sent = build_sync_preview(
            &to_remote,
            &[SyncItemSelection {
                item_id: local_item.item_id.clone(),
                action: SyncResolutionAction::KeepLocal,
                merged_text: None,
            }],
        )
        .unwrap();
        assert_eq!(sent.write_paths, vec!["local.txt"]);
        assert!(sent.delete_paths.is_empty());
        let local_copy = build_sync_preview(
            &to_remote,
            &[SyncItemSelection {
                item_id: local_item.item_id.clone(),
                action: SyncResolutionAction::SaveCopy,
                merged_text: None,
            }],
        )
        .unwrap();
        assert_eq!(local_copy.save_copy_paths, vec!["local.local-copy.txt"]);
        assert!(local_copy.delete_paths.is_empty());

        let to_local = compare_workspace(
            &[RepoCompareInput {
                repo_id: repo_id.clone(),
                repo_name: "docs".into(),
                repo_rel_path: ".".into(),
                local_manifest: &local_m,
                remote_manifest: &remote_m,
                baseline: None,
                local_blobs: &local_blobs,
                remote_blobs: &remote_blobs,
                base_blobs: &empty_blobs,
            }],
            &CompareOptions {
                workspace_copy_id: copy_id,
                direction: SyncDirection::ToLocal,
                baseline_snapshot_id: None,
                baseline_label: None,
                active_write_run_id: None,
                input_pinned: false,
                task_diff: None,
                commit_diff: None,
                push_diff: None,
                bundle_plans: Vec::new(),
                now_ms: 4,
            },
        )
        .unwrap();
        let remote_item = to_local
            .items
            .iter()
            .find(|item| item.rel_path == "remote.txt")
            .unwrap();
        let brought_back = build_sync_preview(
            &to_local,
            &[SyncItemSelection {
                item_id: remote_item.item_id.clone(),
                action: SyncResolutionAction::KeepRemote,
                merged_text: None,
            }],
        )
        .unwrap();
        assert_eq!(brought_back.write_paths, vec!["remote.txt"]);
        assert!(brought_back.delete_paths.is_empty());
        let remote_copy = build_sync_preview(
            &to_local,
            &[SyncItemSelection {
                item_id: remote_item.item_id.clone(),
                action: SyncResolutionAction::SaveCopy,
                merged_text: None,
            }],
        )
        .unwrap();
        assert_eq!(remote_copy.save_copy_paths, vec!["remote.remote-copy.txt"]);
        assert!(remote_copy.delete_paths.is_empty());
    }

    #[test]
    fn skipped_conflicts_do_not_block_partial_preview_and_missing_source_cannot_save_copy() {
        let (base_m, base_blobs) = make_manifest(&[("conflict.txt", b"base\n")]);
        let (local_m, local_blobs) = make_manifest(&[("conflict.txt", b"local edit\n")]);
        let (remote_m, remote_blobs) = make_manifest(&[]);
        let copy_id = WorkspaceCopyId::from("copy-partial");
        let repo_id = RepoId::from("docs");
        let baseline = SyncBaseline {
            snapshot_id: SnapshotId::from("base-1"),
            workspace_copy_id: copy_id.clone(),
            repo_id: repo_id.clone(),
            captured_at_ms: 1,
            git_commit_oid: None,
            entries: base_m.entries.values().cloned().collect(),
        };
        let comparison = compare_workspace(
            &[RepoCompareInput {
                repo_id,
                repo_name: "docs".into(),
                repo_rel_path: ".".into(),
                local_manifest: &local_m,
                remote_manifest: &remote_m,
                baseline: Some(&baseline),
                local_blobs: &local_blobs,
                remote_blobs: &remote_blobs,
                base_blobs: &base_blobs,
            }],
            &CompareOptions {
                workspace_copy_id: copy_id,
                direction: SyncDirection::ToLocal,
                baseline_snapshot_id: Some(SnapshotId::from("base-1")),
                baseline_label: None,
                active_write_run_id: None,
                input_pinned: false,
                task_diff: None,
                commit_diff: None,
                push_diff: None,
                bundle_plans: Vec::new(),
                now_ms: 2,
            },
        )
        .unwrap();
        let conflict = comparison.items.first().unwrap();
        assert_eq!(conflict.kind, SyncDiffKind::DeleteModifyConflict);
        assert!(!conflict.available_actions.contains(&SyncResolutionAction::SaveCopy));

        let skipped = build_sync_preview(
            &comparison,
            &[SyncItemSelection {
                item_id: conflict.item_id.clone(),
                action: SyncResolutionAction::Skip,
                merged_text: None,
            }],
        )
        .unwrap();
        assert!(skipped.unresolved_conflicts.is_empty());
        assert!(skipped.delete_paths.is_empty());
        let keep_local = build_sync_preview(
            &comparison,
            &[SyncItemSelection {
                item_id: conflict.item_id.clone(),
                action: SyncResolutionAction::KeepLocal,
                merged_text: None,
            }],
        )
        .unwrap();
        assert!(keep_local.delete_paths.is_empty());
        let keep_remote = build_sync_preview(
            &comparison,
            &[SyncItemSelection {
                item_id: conflict.item_id.clone(),
                action: SyncResolutionAction::KeepRemote,
                merged_text: None,
            }],
        )
        .unwrap();
        assert_eq!(keep_remote.delete_paths, vec!["conflict.txt"]);
        assert!(build_sync_preview(
            &comparison,
            &[SyncItemSelection {
                item_id: conflict.item_id.clone(),
                action: SyncResolutionAction::SaveCopy,
                merged_text: None,
            }],
        )
        .is_err());
        assert!(build_sync_preview(
            &comparison,
            &[SyncItemSelection {
                item_id: conflict.item_id.clone(),
                action: SyncResolutionAction::Apply,
                merged_text: None,
            }],
        )
        .is_err());
    }

    #[test]
    fn excluded_baseline_path_is_not_classified_as_delete() {
        let (base_m, base_blobs) = make_manifest(&[("ignored.txt", b"baseline\n")]);
        let (mut local_m, local_blobs) = make_manifest(&[]);
        local_m.warnings.push(crate::manifest::ManifestWarning {
            rel_path: "ignored.txt".to_owned(),
            kind: crate::manifest::ExclusionKind::Ignored,
            detail: "ignored by scan".to_owned(),
        });
        local_m.excluded_count = 1;
        let (remote_m, remote_blobs) = make_manifest(&[("ignored.txt", b"baseline\n")]);
        let copy_id = WorkspaceCopyId::from("copy-excluded");
        let repo_id = RepoId::from("docs");
        let baseline = SyncBaseline {
            snapshot_id: SnapshotId::from("base-ignored"),
            workspace_copy_id: copy_id.clone(),
            repo_id: repo_id.clone(),
            captured_at_ms: 1,
            git_commit_oid: None,
            entries: base_m.entries.values().cloned().collect(),
        };
        let comparison = compare_workspace(
            &[RepoCompareInput {
                repo_id,
                repo_name: "docs".into(),
                repo_rel_path: ".".into(),
                local_manifest: &local_m,
                remote_manifest: &remote_m,
                baseline: Some(&baseline),
                local_blobs: &local_blobs,
                remote_blobs: &remote_blobs,
                base_blobs: &base_blobs,
            }],
            &CompareOptions {
                workspace_copy_id: copy_id,
                direction: SyncDirection::ToLocal,
                baseline_snapshot_id: Some(SnapshotId::from("base-ignored")),
                baseline_label: None,
                active_write_run_id: None,
                input_pinned: false,
                task_diff: None,
                commit_diff: None,
                push_diff: None,
                bundle_plans: Vec::new(),
                now_ms: 2,
            },
        )
        .unwrap();
        assert!(comparison.items.is_empty());
    }

    #[test]
    fn multi_repo_preview_keeps_apply_available_when_another_repo_has_no_baseline() {
        let (base_a, base_blobs_a) = make_manifest(&[("tracked.txt", b"base\n")]);
        let (local_a, local_blobs_a) = make_manifest(&[("tracked.txt", b"base\n")]);
        let (remote_a, remote_blobs_a) = make_manifest(&[("tracked.txt", b"server change\n")]);
        let baseline_a = SyncBaseline {
            snapshot_id: SnapshotId::from("base-a"),
            workspace_copy_id: WorkspaceCopyId::from("copy-multi"),
            repo_id: RepoId::from("orders"),
            captured_at_ms: 1,
            git_commit_oid: None,
            entries: base_a.entries.values().cloned().collect(),
        };

        let (local_b, local_blobs_b) = make_manifest(&[("draft.txt", b"local\n")]);
        let (remote_b, remote_blobs_b) = make_manifest(&[("draft.txt", b"remote\n")]);
        let (_, base_blobs_b) = make_manifest(&[]);
        let comparison = compare_workspace(
            &[
                RepoCompareInput {
                    repo_id: RepoId::from("orders"),
                    repo_name: "orders".into(),
                    repo_rel_path: "orders".into(),
                    local_manifest: &local_a,
                    remote_manifest: &remote_a,
                    baseline: Some(&baseline_a),
                    local_blobs: &local_blobs_a,
                    remote_blobs: &remote_blobs_a,
                    base_blobs: &base_blobs_a,
                },
                RepoCompareInput {
                    repo_id: RepoId::from("docs"),
                    repo_name: "docs".into(),
                    repo_rel_path: "docs".into(),
                    local_manifest: &local_b,
                    remote_manifest: &remote_b,
                    baseline: None,
                    local_blobs: &local_blobs_b,
                    remote_blobs: &remote_blobs_b,
                    base_blobs: &base_blobs_b,
                },
            ],
            &CompareOptions {
                workspace_copy_id: WorkspaceCopyId::from("copy-multi"),
                direction: SyncDirection::ToLocal,
                baseline_snapshot_id: None,
                baseline_label: None,
                active_write_run_id: None,
                input_pinned: false,
                task_diff: None,
                commit_diff: None,
                push_diff: None,
                bundle_plans: Vec::new(),
                now_ms: 3,
            },
        )
        .unwrap();
        assert!(!comparison.has_common_baseline);
        let tracked = comparison
            .items
            .iter()
            .find(|item| item.repo_id == RepoId::from("orders"))
            .unwrap();
        assert_eq!(tracked.recommended_action, SyncResolutionAction::Apply);

        let partial = build_sync_preview(
            &comparison,
            &[SyncItemSelection {
                item_id: tracked.item_id.clone(),
                action: SyncResolutionAction::Apply,
                merged_text: None,
            }],
        )
        .unwrap();
        assert_eq!(partial.write_paths, vec!["tracked.txt"]);
        assert!(partial.unresolved_conflicts.is_empty());
    }
}
