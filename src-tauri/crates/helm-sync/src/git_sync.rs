//! Git-aware sync primitives (M3):
//! - Unpushed commit detection & `GitBundlePlan` estimation
//! - Bundle export / import to `refs/helm/tasks/<id>/base` (never creating hosting branches)
//! - Disk-state draft overlay preserving local `.git/index` untouched
//! - Separate `taskDiff` (S vs R), `commitDiff` (A vs candidate), and `pushDiff` (remote vs HEAD)
//! - `open_in_local_worktree` + persistent `DuplicateImportGuard` preventing double-merge

use std::collections::{BTreeMap, HashMap};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use helm_core::headless_ops::{
    capture_repo_tree_oid, create_task_worktree, export_git_bundle, import_git_bundle_to_task_ref,
    sha256_hex, verify_exact_oid, write_file_atomic_mode,
};
use helm_core::protocol::{
    CoreError, GitBundlePlan, ManifestEntryKind, RepoId, SyncDiffBreakdown, WorkspaceCopyId,
};
use serde::{Deserialize, Serialize};
use tokio::process::Command;

use crate::manifest::{normalize_rel_path, scan_directory, ScanOptions, ScannedManifest};
use crate::snapshot::now_ms;

const GIT_TIMEOUT: Duration = Duration::from_secs(30);
const GIT_NET_TIMEOUT: Duration = Duration::from_secs(120);
static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftFileBlob {
    pub rel_path: String,
    /// `None` means file deleted relative to baseline commit.
    pub content: Option<Vec<u8>>,
    pub sha256: Option<String>,
    pub executable: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitBundleTransfer {
    pub repo_id: RepoId,
    pub bundle_bytes: Vec<u8>,
    pub sha256: String,
    pub commit_count: u32,
    pub head_oid: String,
    pub src_ref: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeImportOutcome {
    pub repo_id: RepoId,
    pub worktree_path: PathBuf,
    pub branch: String,
    pub imported_commit_oid: String,
    pub already_imported: bool,
    pub warnings: Vec<String>,
}

async fn run_git(
    git_bin: &Path,
    repo_dir: &Path,
    args: &[&str],
    timeout: Duration,
) -> Result<(i32, Vec<u8>, String), CoreError> {
    let out = tokio::time::timeout(
        timeout,
        Command::new(git_bin)
            .args(args)
            .current_dir(repo_dir)
            .env("GIT_TERMINAL_PROMPT", "0")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| CoreError::io(format!("git 命令超时（{}s）", timeout.as_secs())))?
    .map_err(|e| CoreError::io(format!("执行 git 失败：{e}")))?;

    Ok((
        out.status.code().unwrap_or(if out.status.success() { 0 } else { 1 }),
        out.stdout,
        String::from_utf8_lossy(&out.stderr).into_owned(),
    ))
}

/// Computes a `GitBundlePlan` when the repository has unpushed commits relative to
/// `remote_base_ref` (or has no common remote history at all).
pub async fn compute_git_bundle_plan(
    git_bin: &Path,
    repo_dir: &Path,
    repo_id: &RepoId,
    repo_name: &str,
    remote_base_ref: Option<&str>,
    target_ref: &str,
) -> Result<Option<GitBundlePlan>, CoreError> {
    let head_oid = match verify_exact_oid(git_bin, repo_dir, "HEAD").await {
        Ok(oid) => oid,
        Err(_) => return Ok(None), // Unborn repo (no commits yet) -> handled as plain snapshot
    };

    let (range, lacks_common_history) = match remote_base_ref.filter(|r| !r.trim().is_empty()) {
        Some(base_ref) => {
            if verify_exact_oid(git_bin, repo_dir, base_ref).await.is_ok() {
                (format!("{base_ref}..{head_oid}"), false)
            } else {
                (head_oid.clone(), true)
            }
        }
        None => {
            // Check if any remote-tracking ref is an ancestor of HEAD.
            let (code, stdout, _) = run_git(
                git_bin,
                repo_dir,
                &["rev-list", "--count", &head_oid, "--not", "--remotes"],
                GIT_TIMEOUT,
            )
            .await?;
            if code == 0 {
                let count: u32 = String::from_utf8_lossy(&stdout).trim().parse().unwrap_or(0);
                if count == 0 {
                    return Ok(None);
                }
                let (_, rem_out, _) = run_git(
                    git_bin,
                    repo_dir,
                    &["for-each-ref", "--format=%(refname)", "refs/remotes"],
                    GIT_TIMEOUT,
                )
                .await?;
                let has_remotes = !String::from_utf8_lossy(&rem_out).trim().is_empty();
                if has_remotes {
                    // Use merge-base against all remotes if available.
                    (format!("--remotes..{head_oid}"), false)
                } else {
                    (head_oid.clone(), true)
                }
            } else {
                (head_oid.clone(), true)
            }
        }
    };

    let count_args: Vec<&str> = if range.starts_with("--remotes..") {
        vec!["rev-list", "--count", &head_oid, "--not", "--remotes"]
    } else {
        vec!["rev-list", "--count", &range]
    };
    let (code, stdout, stderr) = run_git(git_bin, repo_dir, &count_args, GIT_TIMEOUT).await?;
    if code != 0 {
        return Err(CoreError::io(format!(
            "统计未推送提交失败：{}",
            stderr.trim()
        )));
    }
    let unpushed_commit_count: u32 = String::from_utf8_lossy(&stdout).trim().parse().unwrap_or(0);
    if unpushed_commit_count == 0 {
        return Ok(None);
    }

    // Estimate object size using `git rev-list --objects` + `cat-file --batch-check`.
    let est_bytes = estimate_commit_range_bytes(git_bin, repo_dir, &head_oid, remote_base_ref)
        .await
        .unwrap_or(u64::from(unpushed_commit_count) * 4096);

    let display_range = if range.starts_with("--remotes..") {
        format!("remotes..{}", &head_oid[..8])
    } else if let Some((l, r)) = range.split_once("..") {
        format!("{l}..{}", &r[..8.min(r.len())])
    } else {
        format!("(完整可达历史) {}", &head_oid[..8])
    };
    let _ = target_ref;

    Ok(Some(GitBundlePlan {
        repo_id: repo_id.clone(),
        repo_name: repo_name.to_owned(),
        unpushed_commit_count,
        commit_range: display_range,
        estimated_bytes: est_bytes,
        lacks_common_history,
        file_only_fallback_available: true,
    }))
}

async fn estimate_commit_range_bytes(
    git_bin: &Path,
    repo_dir: &Path,
    head_oid: &str,
    remote_base_ref: Option<&str>,
) -> Result<u64, CoreError> {
    let range = remote_base_ref.map(|r| format!("{r}..{head_oid}"));
    let args: Vec<&str> = match &range {
        Some(r) => vec!["rev-list", "--objects", "--disk-usage", r.as_str()],
        None => vec!["rev-list", "--objects", "--disk-usage", head_oid],
    };
    let (code, stdout, _) = run_git(git_bin, repo_dir, &args, GIT_TIMEOUT).await?;
    if code == 0 {
        if let Ok(bytes) = String::from_utf8_lossy(&stdout).trim().parse::<u64>() {
            return Ok(bytes);
        }
    }
    Err(CoreError::io("disk-usage unavailable"))
}

/// Exports commits in `rev_range` into an in-memory verified Git bundle.
pub async fn export_unpushed_bundle(
    git_bin: &Path,
    repo_dir: &Path,
    repo_id: &RepoId,
    rev_range: &str,
) -> Result<GitBundleTransfer, CoreError> {
    let head_oid = verify_exact_oid(git_bin, repo_dir, "HEAD").await?;
    let (cnt_code, cnt_out, _) = run_git(
        git_bin,
        repo_dir,
        &["rev-list", "--count", rev_range],
        GIT_TIMEOUT,
    )
    .await?;
    let commit_count = if cnt_code == 0 {
        String::from_utf8_lossy(&cnt_out).trim().parse().unwrap_or(1)
    } else {
        1
    };

    let n = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_dir = std::env::temp_dir().join(format!(
        "helm-sync-bundle-{}-{n}",
        std::process::id()
    ));
    fs::create_dir_all(&tmp_dir).map_err(|e| CoreError::io(e.to_string()))?;
    struct Guard(PathBuf);
    impl Drop for Guard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    let _guard = Guard(tmp_dir.clone());

    let bundle_path = tmp_dir.join("transfer.bundle");
    // Ensure a named ref (`HEAD`) is recorded in the bundle header even when exporting a range.
    let bundle_spec = if rev_range.contains("..") {
        rev_range.to_owned()
    } else {
        "HEAD".to_owned()
    };
    export_git_bundle(git_bin, repo_dir, &bundle_spec, &bundle_path).await?;
    let bundle_bytes = fs::read(&bundle_path).map_err(|e| CoreError::io(e.to_string()))?;
    let sha256 = sha256_hex(&bundle_bytes);
    Ok(GitBundleTransfer {
        repo_id: repo_id.clone(),
        bundle_bytes,
        sha256,
        commit_count,
        head_oid,
        src_ref: "HEAD".to_owned(),
    })
}

/// Verifies digest & imports a received Git bundle into `refs/helm/tasks/<task_id>/base`.
pub async fn import_bundle_to_task_ref(
    git_bin: &Path,
    repo_dir: &Path,
    bundle_bytes: &[u8],
    expected_sha256: &str,
    src_ref: &str,
    task_id: &str,
) -> Result<String, CoreError> {
    let actual = sha256_hex(bundle_bytes);
    if actual != expected_sha256 {
        return Err(CoreError::bad_request(format!(
            "Git bundle 校验和不匹配：期望 {expected_sha256}，实际 {actual}"
        )));
    }
    let n = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_dir = std::env::temp_dir().join(format!(
        "helm-sync-import-{}-{n}",
        std::process::id()
    ));
    fs::create_dir_all(&tmp_dir).map_err(|e| CoreError::io(e.to_string()))?;
    struct Guard(PathBuf);
    impl Drop for Guard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    let _guard = Guard(tmp_dir.clone());
    let bundle_path = tmp_dir.join("incoming.bundle");
    fs::write(&bundle_path, bundle_bytes).map_err(|e| CoreError::io(e.to_string()))?;

    import_git_bundle_to_task_ref(git_bin, repo_dir, &bundle_path, src_ref, task_id).await
}

/// Collects uncommitted disk-state draft changes relative to a baseline commit's
/// clean checkout manifest (or a captured baseline manifest), reading ONLY the
/// working tree on disk — NEVER modifying or reading `.git/index` to overwrite staging (§2.1).
pub fn collect_disk_draft_overlay(
    repo_root: &Path,
    base_manifest: &ScannedManifest,
    selected_paths: Option<&[String]>,
    opts: &ScanOptions,
) -> Result<Vec<DraftFileBlob>, CoreError> {
    let current = scan_directory(repo_root, opts)?;
    let filter: Option<std::collections::HashSet<String>> = match selected_paths {
        Some(paths) => {
            let mut set = std::collections::HashSet::new();
            for p in paths {
                set.insert(normalize_rel_path(p)?);
            }
            Some(set)
        }
        None => None,
    };

    let mut overlay = Vec::new();
    // Added or modified files on disk.
    for (rel, entry) in &current.entries {
        if let Some(ref allow) = filter {
            if !allow.contains(rel) {
                continue;
            }
        }
        if entry.kind != ManifestEntryKind::File {
            continue;
        }
        let unchanged = base_manifest.entries.get(rel).is_some_and(|b| {
            b.sha256 == entry.sha256 && b.executable == entry.executable
        });
        if !unchanged {
            let bytes = fs::read(repo_root.join(rel))
                .map_err(|e| CoreError::io(format!("读取草稿文件 {rel} 失败：{e}")))?;
            overlay.push(DraftFileBlob {
                rel_path: rel.clone(),
                sha256: Some(sha256_hex(&bytes)),
                content: Some(bytes),
                executable: entry.executable,
            });
        }
    }
    // Deleted files relative to base.
    for rel in base_manifest.entries.keys() {
        if let Some(ref allow) = filter {
            if !allow.contains(rel) {
                continue;
            }
        }
        if !current.entries.contains_key(rel) {
            overlay.push(DraftFileBlob {
                rel_path: rel.clone(),
                content: None,
                sha256: None,
                executable: false,
            });
        }
    }
    Ok(overlay)
}

/// Applies disk-state draft blobs onto a remote task worktree without touching `.git/index`.
pub fn apply_disk_draft_overlay(
    target_dir: &Path,
    overlay: &[DraftFileBlob],
) -> Result<Vec<String>, CoreError> {
    let mut touched = Vec::with_capacity(overlay.len());
    for blob in overlay {
        let rel = normalize_rel_path(&blob.rel_path)?;
        let dest = target_dir.join(&rel);
        match &blob.content {
            Some(bytes) => {
                if let Some(expected) = &blob.sha256 {
                    let actual = sha256_hex(bytes);
                    if &actual != expected {
                        return Err(CoreError::bad_request(format!(
                            "草稿文件 {rel} 校验和不匹配"
                        )));
                    }
                }
                if let Some(parent) = dest.parent() {
                    fs::create_dir_all(parent).map_err(|e| CoreError::io(e.to_string()))?;
                }
                let mode = if blob.executable { 0o755 } else { 0o644 };
                let mut f = OpenOptions::new()
                    .write(true)
                    .create(true)
                    .truncate(true)
                    .mode(mode)
                    .open(&dest)
                    .map_err(|e| CoreError::io(e.to_string()))?;
                f.write_all(bytes)
                    .map_err(|e| CoreError::io(e.to_string()))?;
                fs::set_permissions(&dest, fs::Permissions::from_mode(mode))
                    .map_err(|e| CoreError::io(e.to_string()))?;
                touched.push(rel);
            }
            None => {
                if dest.exists() {
                    fs::remove_file(&dest).map_err(|e| CoreError::io(e.to_string()))?;
                }
                touched.push(rel);
            }
        }
    }
    Ok(touched)
}

/// Computes separate accounting for V4 §2.1:
/// 1. `taskDiff`: start snapshot `S` (= A + U) vs current task tree `R`
/// 2. `commitDiff`: base commit `A` vs current task tree `R` (may include `U`)
/// 3. `pushDiff`: hosting remote base ref vs current `HEAD` commits
pub async fn compute_git_diff_accounting(
    git_bin: &Path,
    repo_dir: &Path,
    start_snapshot_tree: Option<&str>,
    base_commit_oid: &str,
    remote_base_ref: Option<&str>,
) -> Result<(SyncDiffBreakdown, SyncDiffBreakdown, SyncDiffBreakdown), CoreError> {
    let current_tree = capture_repo_tree_oid(git_bin, repo_dir).await?;

    let task_base = start_snapshot_tree.unwrap_or(base_commit_oid);
    let task_diff = diff_tree_numstat(
        git_bin,
        repo_dir,
        task_base,
        &current_tree,
        "本次任务改动（相对起点快照 S）",
    )
    .await?;

    let commit_diff = diff_tree_numstat(
        git_bin,
        repo_dir,
        base_commit_oid,
        &current_tree,
        "本次提交范围（相对基线提交 A）",
    )
    .await?;

    let head_oid = verify_exact_oid(git_bin, repo_dir, "HEAD").await?;
    let push_diff = match remote_base_ref {
        Some(rref) if verify_exact_oid(git_bin, repo_dir, rref).await.is_ok() => {
            let mut bd = diff_tree_numstat(
                git_bin,
                repo_dir,
                rref,
                &head_oid,
                "准备推送范围（相对托管仓库基准）",
            )
            .await?;
            let range = format!("{rref}..{head_oid}");
            let (code, stdout, _) =
                run_git(git_bin, repo_dir, &["rev-list", "--count", &range], GIT_TIMEOUT).await?;
            bd.commit_count = Some(if code == 0 {
                String::from_utf8_lossy(&stdout).trim().parse().unwrap_or(0)
            } else {
                0
            });
            bd
        }
        _ => {
            let (code, stdout, _) = run_git(
                git_bin,
                repo_dir,
                &["rev-list", "--count", &head_oid, "--not", "--remotes"],
                GIT_TIMEOUT,
            )
            .await?;
            let cnt = if code == 0 {
                String::from_utf8_lossy(&stdout).trim().parse().unwrap_or(0)
            } else {
                0
            };
            SyncDiffBreakdown {
                changed_files: commit_diff.changed_files,
                additions: commit_diff.additions,
                deletions: commit_diff.deletions,
                commit_count: Some(cnt),
                label: "准备推送范围（相对托管仓库基准）".to_owned(),
            }
        }
    };

    Ok((task_diff, commit_diff, push_diff))
}

async fn diff_tree_numstat(
    git_bin: &Path,
    repo_dir: &Path,
    from_ref: &str,
    to_ref: &str,
    label: &str,
) -> Result<SyncDiffBreakdown, CoreError> {
    let (code, stdout, stderr) = run_git(
        git_bin,
        repo_dir,
        &["diff", "--numstat", from_ref, to_ref],
        GIT_TIMEOUT,
    )
    .await?;
    if code != 0 {
        return Err(CoreError::io(format!(
            "计算差异统计失败（{from_ref}..{to_ref}）：{}",
            stderr.trim()
        )));
    }
    let mut changed_files = 0u32;
    let mut additions = 0u64;
    let mut deletions = 0u64;
    for line in String::from_utf8_lossy(&stdout).lines() {
        let mut parts = line.split('\t');
        let Some(add_s) = parts.next() else {
            continue;
        };
        let Some(del_s) = parts.next() else {
            continue;
        };
        if parts.next().is_none() {
            continue;
        }
        changed_files += 1;
        if let Ok(a) = add_s.parse::<u64>() {
            additions += a;
        }
        if let Ok(d) = del_s.parse::<u64>() {
            deletions += d;
        }
    }
    Ok(SyncDiffBreakdown {
        changed_files,
        additions,
        deletions,
        commit_count: None,
        label: label.to_owned(),
    })
}

// ---------------------------------------------------------------------------
// Duplicate Import Guard & New Local Worktree Opener (§2.2)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedVersionRecord {
    pub workspace_copy_id: WorkspaceCopyId,
    pub repo_id: RepoId,
    pub commit_oid: String,
    pub mode: String, // "newWorktree" | "applyFiles"
    pub imported_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_path: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImportLedgerFile {
    records: BTreeMap<String, ImportedVersionRecord>,
}

/// Prevents importing the same remote commit/result twice (e.g. applying patch files
/// then re-merging the same branch in a new worktree, §2.2).
#[derive(Debug, Clone)]
pub struct DuplicateImportGuard {
    ledger_path: PathBuf,
}

impl DuplicateImportGuard {
    pub fn open(state_dir: PathBuf) -> Result<Self, CoreError> {
        fs::create_dir_all(&state_dir).map_err(|e| CoreError::io(e.to_string()))?;
        Ok(Self {
            ledger_path: state_dir.join("imported_versions.json"),
        })
    }

    fn key(copy_id: &WorkspaceCopyId, repo_id: &RepoId, commit_oid: &str) -> String {
        format!("{}\0{}\0{}", copy_id.as_str(), repo_id.as_str(), commit_oid.trim())
    }

    fn load(&self) -> Result<ImportLedgerFile, CoreError> {
        match fs::read(&self.ledger_path) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map_err(|e| CoreError::io(format!("读取导入记录失败：{e}"))),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(ImportLedgerFile::default()),
            Err(e) => Err(CoreError::io(format!("读取导入记录失败：{e}"))),
        }
    }

    fn save(&self, ledger: &ImportLedgerFile) -> Result<(), CoreError> {
        let bytes = serde_json::to_vec_pretty(ledger)
            .map_err(|e| CoreError::io(e.to_string()))?;
        write_file_atomic_mode(&self.ledger_path, &bytes, 0o600)
    }

    pub fn lookup(
        &self,
        copy_id: &WorkspaceCopyId,
        repo_id: &RepoId,
        commit_oid: &str,
    ) -> Result<Option<ImportedVersionRecord>, CoreError> {
        let ledger = self.load()?;
        Ok(ledger
            .records
            .get(&Self::key(copy_id, repo_id, commit_oid))
            .cloned())
    }

    pub fn is_already_imported(
        &self,
        copy_id: &WorkspaceCopyId,
        repo_id: &RepoId,
        commit_oid: &str,
    ) -> Result<bool, CoreError> {
        Ok(self.lookup(copy_id, repo_id, commit_oid)?.is_some())
    }

    pub fn record_import(
        &self,
        copy_id: &WorkspaceCopyId,
        repo_id: &RepoId,
        commit_oid: &str,
        mode: &str,
        target_path: Option<String>,
    ) -> Result<(), CoreError> {
        let mut ledger = self.load()?;
        let key = Self::key(copy_id, repo_id, commit_oid);
        if let Some(existing) = ledger.records.get(&key) {
            return Err(CoreError::new(
                "duplicateImport",
                format!(
                    "提交 {} 已通过「{}」方式接收，已阻止重复导入合并",
                    &commit_oid[..8.min(commit_oid.len())],
                    existing.mode
                ),
            ));
        }
        ledger.records.insert(
            key,
            ImportedVersionRecord {
                workspace_copy_id: copy_id.clone(),
                repo_id: repo_id.clone(),
                commit_oid: commit_oid.trim().to_owned(),
                mode: mode.to_owned(),
                imported_at_ms: now_ms(),
                target_path,
            },
        );
        self.save(&ledger)
    }
}

/// Opens a remote committed result in a brand-new local Git Worktree via either a
/// received Git bundle (over SSH) or a hosting remote ref, guarded by `DuplicateImportGuard`.
#[allow(clippy::too_many_arguments)]
pub async fn open_in_local_worktree(
    git_bin: &Path,
    local_repo_dir: &Path,
    worktree_target_dir: &Path,
    branch_name: &str,
    bundle: Option<&GitBundleTransfer>,
    remote_fetch_spec: Option<(&str, &str)>, // (remote_name, remote_branch)
    workspace_copy_id: &WorkspaceCopyId,
    repo_id: &RepoId,
    guard: &DuplicateImportGuard,
) -> Result<WorktreeImportOutcome, CoreError> {
    let mut warnings = Vec::new();

    let commit_oid = if let Some(b) = bundle {
        let task_id = format!(
            "import_{}",
            sha256_hex(format!("{}:{}", workspace_copy_id.as_str(), repo_id.as_str()).as_bytes())
                .get(..12)
                .unwrap_or("task")
        );
        import_bundle_to_task_ref(
            git_bin,
            local_repo_dir,
            &b.bundle_bytes,
            &b.sha256,
            &b.src_ref,
            &task_id,
        )
        .await?
    } else if let Some((remote, remote_branch)) = remote_fetch_spec {
        let refspec = format!("refs/heads/{remote_branch}:refs/remotes/{remote}/{remote_branch}");
        let (code, _, stderr) = run_git(
            git_bin,
            local_repo_dir,
            &["fetch", "--no-tags", remote, &refspec],
            GIT_NET_TIMEOUT,
        )
        .await?;
        if code != 0 {
            return Err(CoreError::io(format!(
                "从远端 {remote} 拉取分支 {remote_branch} 失败：{}",
                stderr.trim()
            )));
        }
        verify_exact_oid(
            git_bin,
            local_repo_dir,
            &format!("refs/remotes/{remote}/{remote_branch}"),
        )
        .await?
    } else {
        return Err(CoreError::bad_request(
            "打开本地新 Worktree 必须提供 Git bundle 或远端分支来源",
        ));
    };

    if let Some(prev) = guard.lookup(workspace_copy_id, repo_id, &commit_oid)? {
        warnings.push(format!(
            "版本 {} 已于先前通过「{}」方式接收，已跳过重复创建",
            &commit_oid[..8.min(commit_oid.len())],
            prev.mode
        ));
        return Ok(WorktreeImportOutcome {
            repo_id: repo_id.clone(),
            worktree_path: prev
                .target_path
                .map(PathBuf::from)
                .unwrap_or_else(|| worktree_target_dir.to_path_buf()),
            branch: branch_name.to_owned(),
            imported_commit_oid: commit_oid,
            already_imported: true,
            warnings,
        });
    }

    let created_oid = create_task_worktree(
        git_bin,
        local_repo_dir,
        worktree_target_dir,
        branch_name,
        &commit_oid,
    )
    .await?;

    let target_str = fs::canonicalize(worktree_target_dir)
        .unwrap_or_else(|_| worktree_target_dir.to_path_buf())
        .to_string_lossy()
        .into_owned();
    guard.record_import(
        workspace_copy_id,
        repo_id,
        &created_oid,
        "newWorktree",
        Some(target_str.clone()),
    )?;

    Ok(WorktreeImportOutcome {
        repo_id: repo_id.clone(),
        worktree_path: PathBuf::from(target_str),
        branch: branch_name.to_owned(),
        imported_commit_oid: created_oid,
        already_imported: false,
        warnings,
    })
}

/// Reads a quick Git staging-index + HEAD stamp so pre-apply re-verification detects
/// local branch switches or index changes after preview (§2.2).
pub async fn read_git_index_and_head_stamp(
    git_bin: &Path,
    repo_dir: &Path,
) -> Result<String, CoreError> {
    let head = verify_exact_oid(git_bin, repo_dir, "HEAD")
        .await
        .unwrap_or_else(|_| "unborn".to_owned());
    let (_, branch_out, _) = run_git(
        git_bin,
        repo_dir,
        &["symbolic-ref", "--quiet", "--short", "HEAD"],
        GIT_TIMEOUT,
    )
    .await?;
    let branch = String::from_utf8_lossy(&branch_out).trim().to_owned();
    let (_, idx_out, _) = run_git(
        git_bin,
        repo_dir,
        &["ls-files", "--stage", "-z"],
        GIT_TIMEOUT,
    )
    .await?;
    let idx_hash = sha256_hex(&idx_out);
    Ok(sha256_hex(format!("{branch}\0{head}\0{idx_hash}").as_bytes()))
}

/// Helper for multi-repo index/HEAD stamp aggregation.
pub async fn collect_git_state_stamps(
    git_bin: &Path,
    repos: &[(RepoId, PathBuf)],
) -> Result<HashMap<RepoId, String>, CoreError> {
    let mut out = HashMap::new();
    for (id, path) in repos {
        if path.join(".git").exists() {
            out.insert(id.clone(), read_git_index_and_head_stamp(git_bin, path).await?);
        }
    }
    Ok(out)
}
