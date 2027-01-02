//! M3 Integration Tests: Git Single-Repo, Depth-2 Multi-Repo Non-Git Parent,
//! Duplicate Target Rejection, Unpushed Git Bundle + Disk Draft Overlay Preserving
//! Local Staging Index, Separate taskDiff/commitDiff/pushDiff, Stale Preview Guard,
//! Worktree Open + Duplicate Import Guard, Pinned Input Rejection, and Restore Points.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

use helm_core::headless_ops::{capture_repo_tree_oid, sha256_hex};
use helm_core::protocol::{
    RepoId, RequestId, RunId, SyncBaseline, SyncDiffKind, SyncDirection, SyncItemSelection,
    SyncResolutionAction, WorkspaceCopyId,
};
use helm_sync::{
    apply_disk_draft_overlay, build_sync_preview, collect_disk_draft_overlay, compare_workspace,
    compute_git_bundle_plan, compute_git_diff_accounting, discover_workspace_repos,
    export_unpushed_bundle, import_bundle_to_task_ref, open_in_local_worktree, scan_directory,
    validate_repo_mappings, ApplyEngine, CompareOptions, DuplicateImportGuard, FileSnapshotLedger,
    FsBlobReader, LedgerBlobReader, RepoCompareInput, ScanOptions, StagedBatchRequest,
    StagedFilePayload,
};

static SEQ: AtomicU64 = AtomicU64::new(1);

struct TmpDir(PathBuf);
impl TmpDir {
    fn new(tag: &str) -> Self {
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "helm-sync-m3-{tag}-{}-{n}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
}
impl Drop for TmpDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(args)
        .current_dir(dir)
        .env("GIT_AUTHOR_NAME", "Helm Test")
        .env("GIT_AUTHOR_EMAIL", "test@example.com")
        .env("GIT_COMMITTER_NAME", "Helm Test")
        .env("GIT_COMMITTER_EMAIL", "test@example.com")
        .output()
        .expect("git must execute");
    assert!(
        out.status.success(),
        "git {:?} in {} failed: {}",
        args,
        dir.display(),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

#[test]
fn m3_discovers_single_repo_and_depth2_multi_repo_and_rejects_duplicate_targets() {
    let tmp = TmpDir::new("discover");

    // 1. Single repo root
    let single = tmp.0.join("single");
    fs::create_dir_all(&single).unwrap();
    git(&single, &["init", "-b", "main"]);
    let found_single = discover_workspace_repos(&single, Some(2)).unwrap();
    assert_eq!(found_single.len(), 1);
    assert_eq!(found_single[0].rel_path, ".");
    assert!(found_single[0].is_git);

    // 2. Non-Git parent with depth-1 & depth-2 repos (and depth-3 ignored at depth 2)
    let parent = tmp.0.join("shop");
    let orders = parent.join("orders");
    let payments = parent.join("services/payments");
    let too_deep = parent.join("a/b/deep_repo");
    fs::create_dir_all(&orders).unwrap();
    fs::create_dir_all(&payments).unwrap();
    fs::create_dir_all(&too_deep).unwrap();
    git(&orders, &["init", "-b", "main"]);
    git(&payments, &["init", "-b", "main"]);
    git(&too_deep, &["init", "-b", "main"]);
    // Also place a plain docs file at parent root -> parent manifest must skip nested Git repos.
    fs::write(parent.join("README.md"), "workspace\n").unwrap();
    fs::write(orders.join("order.rs"), "fn order() {}\n").unwrap();

    let found_multi = discover_workspace_repos(&parent, Some(2)).unwrap();
    let rels: Vec<&str> = found_multi.iter().map(|r| r.rel_path.as_str()).collect();
    assert_eq!(rels, vec!["orders", "services/payments"]);

    let parent_manifest = scan_directory(&parent, &ScanOptions::default()).unwrap();
    assert!(parent_manifest.entries.contains_key("README.md"));
    assert!(!parent_manifest.entries.contains_key("orders/order.rs"));

    // 3. Duplicate canonical target mapping rejection (via symlink alias)
    let alias = tmp.0.join("orders_alias");
    std::os::unix::fs::symlink(&orders, &alias).unwrap();
    let err = validate_repo_mappings(&[
        (RepoId::from("orders"), orders.clone()),
        (RepoId::from("orders-dup"), alias),
    ])
    .unwrap_err();
    assert!(err.message.contains("映射冲突"));
}

#[tokio::test]
async fn m3_unpushed_bundle_and_disk_draft_preserve_local_staging_index_and_separate_diff_scopes() {
    let tmp = TmpDir::new("bundle-draft");
    let git_bin = Path::new("git");

    // Set up bare hosting remote + local repo + remote mirror.
    let hosting = tmp.0.join("hosting.git");
    let local_repo = tmp.0.join("local/orders");
    let remote_repo = tmp.0.join("remote/orders");
    fs::create_dir_all(&hosting).unwrap();
    fs::create_dir_all(&local_repo).unwrap();
    fs::create_dir_all(&remote_repo).unwrap();

    git(&hosting, &["init", "--bare"]);
    git(&local_repo, &["init", "-b", "main"]);
    fs::write(local_repo.join("refund.rs"), "fn refund() { let retries = 2; }\n").unwrap();
    fs::write(local_repo.join("staged_only.rs"), "const V = 1;\n").unwrap();
    git(&local_repo, &["add", "."]);
    git(&local_repo, &["commit", "-m", "initial"]);
    let shared_oid = git(&local_repo, &["rev-parse", "HEAD"]);
    git(
        &local_repo,
        &["remote", "add", "origin", hosting.to_str().unwrap()],
    );
    git(&local_repo, &["push", "-u", "origin", "main"]);

    // Clone into remote dev server repo at `shared_oid`.
    git(
        &remote_repo,
        &["clone", hosting.to_str().unwrap(), "."],
    );

    // Local makes an UNPUSHED commit A on feature/pay, PLUS a staged edit and an unstaged draft U.
    git(&local_repo, &["checkout", "-b", "feature/pay"]);
    fs::write(
        local_repo.join("refund.rs"),
        "fn refund() { let retries = 2; /* local unpushed commit */ }\n",
    )
    .unwrap();
    git(&local_repo, &["add", "refund.rs"]);
    git(&local_repo, &["commit", "-m", "wip: local unpushed commit"]);
    let commit_a = git(&local_repo, &["rev-parse", "HEAD"]);

    // Snapshot clean commit A manifest before creating local staged + unstaged drafts.
    let clean_a_manifest = scan_directory(&local_repo, &ScanOptions::default()).unwrap();

    // Create a staged change in local index AND an additional unstaged disk edit U.
    fs::write(local_repo.join("staged_only.rs"), "const V = 2;\n").unwrap();
    git(&local_repo, &["add", "staged_only.rs"]);
    let index_before = git(&local_repo, &["ls-files", "--stage"]);
    fs::write(local_repo.join("staged_only.rs"), "const V = 3;\n").unwrap();
    fs::write(local_repo.join("draft_note.txt"), "untracked user draft U\n").unwrap();

    // 1. Compute GitBundlePlan -> detects 1 unpushed commit relative to origin/main.
    let repo_id = RepoId::from("orders");
    let plan = compute_git_bundle_plan(
        git_bin,
        &local_repo,
        &repo_id,
        "orders",
        Some("refs/remotes/origin/main"),
        "refs/helm/tasks/t42/base",
    )
    .await
    .unwrap()
    .expect("should detect unpushed commit");
    assert_eq!(plan.unpushed_commit_count, 1);
    assert!(!plan.lacks_common_history);

    // 2. Export bundle & import into remote repo task ref (without pushing to hosting remote!).
    let bundle = export_unpushed_bundle(git_bin, &local_repo, &repo_id, "refs/remotes/origin/main..HEAD")
        .await
        .unwrap();
    let imported_oid = import_bundle_to_task_ref(
        git_bin,
        &remote_repo,
        &bundle.bundle_bytes,
        &bundle.sha256,
        &bundle.src_ref,
        "t42",
    )
    .await
    .unwrap();
    assert_eq!(imported_oid, commit_a);
    // Hosting remote must still ONLY have `main` at `shared_oid` (no draft branch leaked!).
    let hosting_refs = git(&hosting, &["for-each-ref", "--format=%(refname) %(objectname)"]);
    assert_eq!(hosting_refs, format!("refs/heads/main {shared_oid}"));

    // 3. Create remote task worktree from imported commit A and overlay disk drafts U.
    let task_dir = tmp.0.join("remote_tasks/refund-042/orders");
    helm_core::headless_ops::create_task_worktree(
        git_bin,
        &remote_repo,
        &task_dir,
        "helm/refund-042",
        &imported_oid,
    )
    .await
    .unwrap();

    let overlay = collect_disk_draft_overlay(
        &local_repo,
        &clean_a_manifest,
        None,
        &ScanOptions::default(),
    )
    .unwrap();
    apply_disk_draft_overlay(&task_dir, &overlay).unwrap();

    // Verify local `.git/index` was NOT touched by collecting/applying overlay!
    let index_after = git(&local_repo, &["ls-files", "--stage"]);
    assert_eq!(index_before, index_after);
    // Remote task dir received final disk content (`V = 3` + `draft_note.txt`) with clean index.
    assert_eq!(
        fs::read_to_string(task_dir.join("staged_only.rs")).unwrap(),
        "const V = 3;\n"
    );
    assert_eq!(
        fs::read_to_string(task_dir.join("draft_note.txt")).unwrap(),
        "untracked user draft U\n"
    );
    assert!(git(&task_dir, &["diff", "--cached", "--name-only"]).is_empty());

    // 4. Separate accounting: capture start snapshot S = A + U, then simulate agent editing R.
    let start_tree_s = capture_repo_tree_oid(git_bin, &task_dir).await.unwrap();
    fs::write(
        task_dir.join("refund.rs"),
        "fn refund() { let retries = 4; /* agent fix */ }\n",
    )
    .unwrap();

    let (task_diff, commit_diff, push_diff) = compute_git_diff_accounting(
        git_bin,
        &task_dir,
        Some(&start_tree_s),
        &commit_a,
        Some("refs/remotes/origin/main"),
    )
    .await
    .unwrap();

    // taskDiff (S -> R): only 1 file (`refund.rs`) touched by the agent!
    assert_eq!(task_diff.changed_files, 1);
    // commitDiff (A -> R): 3 files (`refund.rs`, `staged_only.rs`, `draft_note.txt`, including U)!
    assert_eq!(commit_diff.changed_files, 3);
    // pushDiff (origin/main -> HEAD): 1 unpushed commit (commit A).
    assert_eq!(push_diff.commit_count, Some(1));
}

#[tokio::test]
async fn m3_worktree_open_duplicate_import_guard_stale_preview_and_pinned_input() {
    let tmp = TmpDir::new("guards");
    let git_bin = Path::new("git");

    let local_repo = tmp.0.join("local/orders");
    let remote_task = tmp.0.join("remote/tasks/orders");
    fs::create_dir_all(&local_repo).unwrap();
    fs::create_dir_all(&remote_task).unwrap();

    git(&local_repo, &["init", "-b", "main"]);
    fs::write(local_repo.join("a.txt"), "base\n").unwrap();
    git(&local_repo, &["add", "."]);
    git(&local_repo, &["commit", "-m", "base"]);
    let base_oid = git(&local_repo, &["rev-parse", "HEAD"]);

    git(&remote_task, &["clone", local_repo.to_str().unwrap(), "."]);
    git(&remote_task, &["checkout", "-b", "helm/task-99"]);
    fs::write(remote_task.join("a.txt"), "remote fix\n").unwrap();
    git(&remote_task, &["add", "."]);
    git(&remote_task, &["commit", "-m", "fix: remote task"]);
    let remote_oid = git(&remote_task, &["rev-parse", "HEAD"]);

    // 1. Export remote committed branch via bundle -> open in a new local Worktree.
    let repo_id = RepoId::from("orders");
    let copy_id = WorkspaceCopyId::from("copy-99");
    let bundle = export_unpushed_bundle(git_bin, &remote_task, &repo_id, &format!("{base_oid}..HEAD"))
        .await
        .unwrap();

    let guard = DuplicateImportGuard::open(tmp.0.join("import_state")).unwrap();
    let wt_dir = tmp.0.join("local/orders/.worktree/task-99");
    let first = open_in_local_worktree(
        git_bin,
        &local_repo,
        &wt_dir,
        "helm/task-99",
        Some(&bundle),
        None,
        &copy_id,
        &repo_id,
        &guard,
    )
    .await
    .unwrap();
    assert!(!first.already_imported);
    assert_eq!(first.imported_commit_oid, remote_oid);
    assert_eq!(fs::read_to_string(wt_dir.join("a.txt")).unwrap(), "remote fix\n");
    // Original local checkout stays untouched!
    assert_eq!(fs::read_to_string(local_repo.join("a.txt")).unwrap(), "base\n");

    // 2. Duplicate import guard prevents importing/merging the same remote commit twice.
    let second = open_in_local_worktree(
        git_bin,
        &local_repo,
        &tmp.0.join("local/orders/.worktree/task-99-again"),
        "helm/task-99-again",
        Some(&bundle),
        None,
        &copy_id,
        &repo_id,
        &guard,
    )
    .await
    .unwrap();
    assert!(second.already_imported);
    assert!(guard.is_already_imported(&copy_id, &repo_id, &remote_oid).unwrap());

    // 3. Stale-preview rejection + pinned-input rejection + restore point rollback.
    let engine = ApplyEngine::open(tmp.0.join("apply_state")).unwrap();
    let ledger = FileSnapshotLedger::open(tmp.0.join("apply_state")).unwrap();
    let snap = ledger
        .capture_snapshot(&local_repo, "S0", &ScanOptions::default())
        .unwrap();
    let baseline = SyncBaseline {
        snapshot_id: snap.snapshot_id.clone(),
        workspace_copy_id: copy_id.clone(),
        repo_id: repo_id.clone(),
        captured_at_ms: 1,
        git_commit_oid: Some(base_oid),
        entries: snap.entries.values().cloned().collect(),
    };
    let local_m = scan_directory(&local_repo, &ScanOptions::default()).unwrap();
    let remote_m = scan_directory(&remote_task, &ScanOptions::default()).unwrap();

    let cmp = compare_workspace(
        &[RepoCompareInput {
            repo_id: repo_id.clone(),
            repo_name: "orders".into(),
            repo_rel_path: ".".into(),
            local_manifest: &local_m,
            remote_manifest: &remote_m,
            baseline: Some(&baseline),
            local_blobs: &FsBlobReader::new(local_repo.clone()),
            remote_blobs: &FsBlobReader::new(remote_task.clone()),
            base_blobs: &LedgerBlobReader::new(&ledger),
        }],
        &CompareOptions {
            workspace_copy_id: copy_id.clone(),
            direction: SyncDirection::ToLocal,
            baseline_snapshot_id: Some(snap.snapshot_id.clone()),
            baseline_label: Some("S0".into()),
            active_write_run_id: Some(RunId::from("run-active")),
            input_pinned: true,
            task_diff: None,
            commit_diff: None,
            push_diff: None,
            bundle_plans: Vec::new(),
            now_ms: 10,
        },
    )
    .unwrap();
    assert!(cmp.active_write_blocked);
    let a_item = cmp.items.iter().find(|i| i.rel_path == "a.txt").unwrap();
    assert_eq!(a_item.kind, SyncDiffKind::ServerOnly);
    let preview = build_sync_preview(
        &cmp,
        &[SyncItemSelection {
            item_id: a_item.item_id.clone(),
            action: SyncResolutionAction::Apply,
            merged_text: None,
        }],
    )
    .unwrap();
    assert_eq!(preview.write_paths, vec!["a.txt"]);

    let mut target_roots = HashMap::new();
    target_roots.insert(repo_id.clone(), local_repo.clone());
    let payload_bytes = b"remote fix\n".to_vec();
    let payload = StagedFilePayload {
        repo_id: repo_id.clone(),
        rel_path: "a.txt".into(),
        sha256: Some(sha256_hex(&payload_bytes)),
        content: Some(payload_bytes),
        executable: false,
        is_delete: false,
        save_copy_rel_path: None,
    };

    // Pinned / active-write copy rejects apply.
    let pinned_err = engine
        .apply_staged_batch(&StagedBatchRequest {
            request_id: RequestId::from("req-pinned"),
            workspace_copy_id: copy_id.clone(),
            target_side: "local".into(),
            target_roots: target_roots.clone(),
            expected_target_revision: Some(cmp.local_revision.clone()),
            active_write_blocked: true,
            payloads: vec![payload.clone()],
            create_restore_point: true,
            restore_label: "before pull".into(),
            scan_options: ScanOptions::default(),
            fail_after_applied_files: None,
        })
        .unwrap_err();
    assert_eq!(pinned_err.code, "forbidden");

    // Mutate local file AFTER preview -> apply MUST fail with `stalePreview`!
    fs::write(local_repo.join("a.txt"), "local edited after preview\n").unwrap();
    let stale_err = engine
        .apply_staged_batch(&StagedBatchRequest {
            request_id: RequestId::from("req-stale"),
            workspace_copy_id: copy_id.clone(),
            target_side: "local".into(),
            target_roots: target_roots.clone(),
            expected_target_revision: Some(cmp.local_revision.clone()),
            active_write_blocked: false,
            payloads: vec![payload.clone()],
            create_restore_point: true,
            restore_label: "before pull".into(),
            scan_options: ScanOptions::default(),
            fail_after_applied_files: None,
        })
        .unwrap_err();
    assert_eq!(stale_err.code, "stalePreview");

    // Re-scan fresh revision -> apply succeeds, creates restore point, and rollback restores exact prior bytes!
    let fresh_rev = ApplyEngine::compute_combined_revision(&target_roots, &ScanOptions::default()).unwrap();
    let applied = engine
        .apply_staged_batch(&StagedBatchRequest {
            request_id: RequestId::from("req-ok"),
            workspace_copy_id: copy_id.clone(),
            target_side: "local".into(),
            target_roots: target_roots.clone(),
            expected_target_revision: Some(fresh_rev),
            active_write_blocked: false,
            payloads: vec![payload],
            create_restore_point: true,
            restore_label: "before pull".into(),
            scan_options: ScanOptions::default(),
            fail_after_applied_files: None,
        })
        .unwrap();
    assert_eq!(fs::read_to_string(local_repo.join("a.txt")).unwrap(), "remote fix\n");
    let rp_id = applied
        .result
        .restore_point
        .as_ref()
        .unwrap()
        .restore_point_id
        .clone();

    engine
        .restore_from_point(&RequestId::from("req-restore"), &copy_id, &rp_id, &target_roots)
        .unwrap();
    assert_eq!(
        fs::read_to_string(local_repo.join("a.txt")).unwrap(),
        "local edited after preview\n"
    );

    // Ensure no-baseline comparison forbids automatic overwrite/delete.
    let no_base_cmp = compare_workspace(
        &[RepoCompareInput {
            repo_id: repo_id.clone(),
            repo_name: "orders".into(),
            repo_rel_path: ".".into(),
            local_manifest: &local_m,
            remote_manifest: &remote_m,
            baseline: None,
            local_blobs: &FsBlobReader::new(local_repo.clone()),
            remote_blobs: &FsBlobReader::new(remote_task.clone()),
            base_blobs: &LedgerBlobReader::new(&ledger),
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
            now_ms: 20,
        },
    )
    .unwrap();
    assert!(!no_base_cmp.has_common_baseline);
    let item_nb = no_base_cmp.items.iter().find(|i| i.rel_path == "a.txt").unwrap();
    assert_eq!(item_nb.recommended_action, SyncResolutionAction::Skip);
    assert!(build_sync_preview(
        &no_base_cmp,
        &[SyncItemSelection {
            item_id: item_nb.item_id.clone(),
            action: SyncResolutionAction::Apply,
            merged_text: None,
        }],
    )
    .is_err());
    let _ = BTreeMap::<String, String>::new();
}
