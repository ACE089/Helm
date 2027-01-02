//! M4 True No-Git Round-Trip Test:
//! Runs with `PATH` stripped to an empty directory containing ZERO `git` binary
//! (and verifies `git` cannot be executed!). Exercises the full plain-folder
//! lifecycle from V4 §2 & §6 M4:
//! 1. Create independent task copy from selected file snapshot (original untouched).
//! 2. Edit both sides:
//!    - server-only addition (`server_new.txt`)
//!    - local-only edit (`local_only.txt`)
//!    - non-overlapping text edits (`auto_merge.txt`)
//!    - same-line text conflict (`conflict.txt`: base 2, local 3, remote 4)
//!    - delete-vs-modify conflict (`del_mod.txt`)
//!    - server-only deletion (`to_delete.txt`) requiring explicit `ConfirmDelete`
//! 3. Verify partial bring-back of selected files while leaving omitted conflicts
//!    and local-only edits untouched; verify baseline `B` advances ONLY for
//!    confirmed files.
//! 4. Verify explicit delete confirmation gate (plain `Apply` rejected for deletion).
//! 5. Verify interrupted mid-batch recovery via batch journal + restore point rollback.
//! 6. Assert ZERO `.git` directory or file exists anywhere under local, remote, or state dirs.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use helm_core::headless_ops::sha256_hex;
use helm_core::protocol::{
    RepoId, RequestId, SyncBaseline, SyncConflictResolution, SyncDiffKind, SyncDirection,
    SyncItemSelection, SyncResolutionAction, SyncResolveConflictRequest, WorkspaceCopyId,
};
use helm_sync::{
    build_sync_preview, compare_workspace, discover_workspace_repos, resolve_conflict_item,
    scan_directory, ApplyEngine, CompareOptions, FileSnapshotLedger, FsBlobReader,
    LedgerBlobReader, RepoCompareInput, ScanOptions, StagedBatchRequest, StagedFilePayload,
};

static SEQ: AtomicU64 = AtomicU64::new(1);

struct TmpDir(PathBuf);
impl TmpDir {
    fn new(tag: &str) -> Self {
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "helm-sync-m4-nogit-{tag}-{}-{n}",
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

fn assert_no_git_anywhere(root: &Path) {
    for entry in fs::read_dir(root).unwrap().flatten() {
        let name = entry.file_name();
        assert_ne!(
            name.to_string_lossy(),
            ".git",
            "found forbidden .git inside {}",
            root.display()
        );
        let path = entry.path();
        if path.is_dir() {
            assert_no_git_anywhere(&path);
        }
    }
}

#[test]
fn m4_full_no_git_round_trip_with_stripped_path_and_batch_recovery() {
    let tmp = TmpDir::new("e2e");
    let empty_bin = tmp.0.join("empty_bin");
    fs::create_dir_all(&empty_bin).unwrap();

    // Strip PATH to an empty directory so any accidental `git` invocation would fail immediately.
    let saved_path = std::env::var_os("PATH");
    std::env::set_var("PATH", &empty_bin);
    struct RestorePath(Option<std::ffi::OsString>);
    impl Drop for RestorePath {
        fn drop(&mut self) {
            if let Some(p) = self.0.take() {
                std::env::set_var("PATH", p);
            }
        }
    }
    let _path_guard = RestorePath(saved_path);

    // Sanity check: `git` is genuinely unavailable on PATH!
    assert!(std::process::Command::new("git").arg("--version").output().is_err());

    let local_dir = tmp.0.join("mac_docs");
    let remote_task = tmp.0.join("srv_tasks/docs-042");
    let state_dir = tmp.0.join("helm_state");
    fs::create_dir_all(&local_dir).unwrap();

    // Initial plain-folder contents (no Git anywhere).
    fs::write(local_dir.join("local_only.txt"), "local v1\n").unwrap();
    fs::write(
        local_dir.join("auto_merge.txt"),
        "title: old\nsection: body\nretries: 2\n",
    )
    .unwrap();
    fs::write(local_dir.join("conflict.txt"), "head\nretries = 2\ntail\n").unwrap();
    fs::write(local_dir.join("del_mod.txt"), "keep or remove?\n").unwrap();
    fs::write(local_dir.join("to_delete.txt"), "obsolete\n").unwrap();
    fs::write(local_dir.join("unselected.txt"), "never sent\n").unwrap();

    // Discovery recognizes this as a plain folder (`is_git: false`).
    let discovered = discover_workspace_repos(&local_dir, Some(2)).unwrap();
    assert_eq!(discovered.len(), 1);
    assert!(!discovered[0].is_git);

    // 1. Capture selected snapshot S42 (excluding `unselected.txt`) and materialize remote task copy.
    let engine = ApplyEngine::open(state_dir.clone()).unwrap();
    let ledger = FileSnapshotLedger::open(state_dir.clone()).unwrap();
    let s42 = ledger
        .capture_selected_snapshot(
            &local_dir,
            "S42",
            &[
                "local_only.txt".into(),
                "auto_merge.txt".into(),
                "conflict.txt".into(),
                "del_mod.txt".into(),
                "to_delete.txt".into(),
            ],
            &ScanOptions::default(),
        )
        .unwrap();
    ledger.materialize_snapshot(&s42.snapshot_id, &remote_task).unwrap();
    assert!(!remote_task.join("unselected.txt").exists());

    let copy_id = WorkspaceCopyId::from("copy-nogit-42");
    let repo_id = RepoId::from("docs");
    ledger
        .save_baseline(&SyncBaseline {
            snapshot_id: s42.snapshot_id.clone(),
            workspace_copy_id: copy_id.clone(),
            repo_id: repo_id.clone(),
            captured_at_ms: 100,
            git_commit_oid: None,
            entries: s42.entries.values().cloned().collect(),
        })
        .unwrap();

    // 2. Divergent edits on both sides (simulating overnight run + Mac edits).
    // Local edits:
    fs::write(local_dir.join("local_only.txt"), "local v2 (must stay!)\n").unwrap();
    fs::write(
        local_dir.join("auto_merge.txt"),
        "title: new prompt\nsection: body\nretries: 2\n",
    )
    .unwrap();
    fs::write(local_dir.join("conflict.txt"), "head\nretries = 3\ntail\n").unwrap();
    fs::write(local_dir.join("del_mod.txt"), "local edited after remote deleted\n").unwrap();

    // Remote edits:
    fs::write(remote_task.join("server_new.txt"), "created overnight on server\n").unwrap();
    fs::write(
        remote_task.join("auto_merge.txt"),
        "title: old\nsection: body\nretries: 4\n",
    )
    .unwrap();
    fs::write(remote_task.join("conflict.txt"), "head\nretries = 4\ntail\n").unwrap();
    fs::remove_file(remote_task.join("del_mod.txt")).unwrap();
    fs::remove_file(remote_task.join("to_delete.txt")).unwrap();

    // 3. Compare ToLocal against common baseline B (S42).
    let baseline = ledger.load_baseline(&copy_id, &repo_id).unwrap().unwrap();
    let local_m = scan_directory(&local_dir, &ScanOptions::default()).unwrap();
    let remote_m = scan_directory(&remote_task, &ScanOptions::default()).unwrap();
    let cmp = compare_workspace(
        &[RepoCompareInput {
            repo_id: repo_id.clone(),
            repo_name: "docs".into(),
            repo_rel_path: ".".into(),
            local_manifest: &local_m,
            remote_manifest: &remote_m,
            baseline: Some(&baseline),
            local_blobs: &FsBlobReader::new(local_dir.clone()),
            remote_blobs: &FsBlobReader::new(remote_task.clone()),
            base_blobs: &LedgerBlobReader::new(&ledger),
        }],
        &CompareOptions {
            workspace_copy_id: copy_id.clone(),
            direction: SyncDirection::ToLocal,
            baseline_snapshot_id: Some(s42.snapshot_id.clone()),
            baseline_label: Some("S42".into()),
            active_write_run_id: None,
            input_pinned: false,
            task_diff: None,
            commit_diff: None,
            push_diff: None,
            bundle_plans: Vec::new(),
            now_ms: 200,
        },
    )
    .unwrap();

    let by_path: HashMap<&str, _> = cmp
        .items
        .iter()
        .map(|i| (i.rel_path.as_str(), i))
        .collect();

    assert_eq!(by_path["server_new.txt"].kind, SyncDiffKind::ServerOnly);
    assert_eq!(by_path["server_new.txt"].recommended_action, SyncResolutionAction::Apply);

    assert_eq!(by_path["local_only.txt"].kind, SyncDiffKind::LocalOnly);
    assert_eq!(by_path["local_only.txt"].recommended_action, SyncResolutionAction::Skip);

    assert_eq!(by_path["auto_merge.txt"].kind, SyncDiffKind::AutoMergeable);
    assert_eq!(
        by_path["auto_merge.txt"].merged_preview.as_deref(),
        Some("title: new prompt\nsection: body\nretries: 4\n")
    );

    assert_eq!(by_path["conflict.txt"].kind, SyncDiffKind::TextConflict);
    assert!(by_path["conflict.txt"]
        .conflict_markers
        .as_deref()
        .unwrap()
        .contains("<<<<<<< Local\nretries = 3\n"));

    assert_eq!(by_path["del_mod.txt"].kind, SyncDiffKind::DeleteModifyConflict);
    assert_eq!(by_path["to_delete.txt"].kind, SyncDiffKind::ServerOnly);
    assert!(by_path["to_delete.txt"].is_delete);
    assert_eq!(
        by_path["to_delete.txt"].recommended_action,
        SyncResolutionAction::ConfirmDelete
    );

    // 4. Explicit delete confirmation gate: trying plain `Apply` on a server deletion fails!
    let bad_del_preview = build_sync_preview(
        &cmp,
        &[SyncItemSelection {
            item_id: by_path["to_delete.txt"].item_id.clone(),
            action: SyncResolutionAction::Apply,
            merged_text: None,
        }],
    );
    assert!(bad_del_preview.is_err());

    // 5. Partial bring-back: bring ONLY `server_new.txt` + `auto_merge.txt` + confirmed `to_delete.txt`,
    //    leaving `conflict.txt`, `del_mod.txt`, and `local_only.txt` untouched!
    let good_preview = build_sync_preview(
        &cmp,
        &[
            SyncItemSelection {
                item_id: by_path["server_new.txt"].item_id.clone(),
                action: SyncResolutionAction::Apply,
                merged_text: None,
            },
            SyncItemSelection {
                item_id: by_path["auto_merge.txt"].item_id.clone(),
                action: SyncResolutionAction::UseMerged,
                merged_text: None,
            },
            SyncItemSelection {
                item_id: by_path["to_delete.txt"].item_id.clone(),
                action: SyncResolutionAction::ConfirmDelete,
                merged_text: None,
            },
        ],
    )
    .unwrap();
    assert_eq!(good_preview.write_paths.len(), 2);
    assert_eq!(good_preview.delete_paths, vec!["to_delete.txt"]);
    assert!(good_preview.unresolved_conflicts.is_empty());

    let mut target_roots = HashMap::new();
    target_roots.insert(repo_id.clone(), local_dir.clone());

    let new_bytes = fs::read(remote_task.join("server_new.txt")).unwrap();
    let merged_bytes = by_path["auto_merge.txt"]
        .merged_preview
        .as_ref()
        .unwrap()
        .as_bytes()
        .to_vec();

    let batch_payloads = vec![
        StagedFilePayload {
            repo_id: repo_id.clone(),
            rel_path: "server_new.txt".into(),
            sha256: Some(sha256_hex(&new_bytes)),
            content: Some(new_bytes.clone()),
            executable: false,
            is_delete: false,
            save_copy_rel_path: None,
        },
        StagedFilePayload {
            repo_id: repo_id.clone(),
            rel_path: "auto_merge.txt".into(),
            sha256: Some(sha256_hex(&merged_bytes)),
            content: Some(merged_bytes.clone()),
            executable: false,
            is_delete: false,
            save_copy_rel_path: None,
        },
        StagedFilePayload {
            repo_id: repo_id.clone(),
            rel_path: "to_delete.txt".into(),
            sha256: None,
            content: None,
            executable: false,
            is_delete: true,
            save_copy_rel_path: None,
        },
    ];

    // 6. Simulate mid-batch crash after 1 file -> verify batch journal + restore point recovery!
    let crash = engine
        .apply_staged_batch(&StagedBatchRequest {
            request_id: RequestId::from("req-crash"),
            workspace_copy_id: copy_id.clone(),
            target_side: "local".into(),
            target_roots: target_roots.clone(),
            expected_target_revision: Some(cmp.local_revision.clone()),
            active_write_blocked: false,
            payloads: batch_payloads.clone(),
            create_restore_point: true,
            restore_label: "before bring-back".into(),
            scan_options: ScanOptions::default(),
            fail_after_applied_files: Some(1),
        })
        .unwrap_err();
    assert_eq!(crash.code, "batchInterrupted");
    // File 1 was written before interruption, file 2 was NOT yet written.
    assert!(local_dir.join("server_new.txt").exists());
    assert_eq!(
        fs::read_to_string(local_dir.join("auto_merge.txt")).unwrap(),
        "title: new prompt\nsection: body\nretries: 2\n"
    );

    let interrupted = engine.find_interrupted_batches(&copy_id).unwrap();
    assert_eq!(interrupted.len(), 1);
    assert_eq!(interrupted[0].status, "interrupted");

    // Recover interrupted batch -> rolls back cleanly to exact pre-batch state!
    let recovered = engine
        .recover_interrupted_batch(&RequestId::from("req-recover"), &copy_id, &target_roots)
        .unwrap()
        .expect("should recover interrupted batch");
    assert_eq!(recovered.deleted_paths, vec!["server_new.txt"]);
    assert!(!local_dir.join("server_new.txt").exists());
    assert!(local_dir.join("to_delete.txt").exists());
    assert!(engine.find_interrupted_batches(&copy_id).unwrap().is_empty());

    // 7. Re-apply cleanly without fault injection.
    let applied = engine
        .apply_staged_batch(&StagedBatchRequest {
            request_id: RequestId::from("req-apply-clean"),
            workspace_copy_id: copy_id.clone(),
            target_side: "local".into(),
            target_roots: target_roots.clone(),
            expected_target_revision: Some(cmp.local_revision.clone()),
            active_write_blocked: false,
            payloads: batch_payloads,
            create_restore_point: true,
            restore_label: "before clean bring-back".into(),
            scan_options: ScanOptions::default(),
            fail_after_applied_files: None,
        })
        .unwrap();

    assert_eq!(
        fs::read_to_string(local_dir.join("server_new.txt")).unwrap(),
        "created overnight on server\n"
    );
    assert_eq!(
        fs::read_to_string(local_dir.join("auto_merge.txt")).unwrap(),
        "title: new prompt\nsection: body\nretries: 4\n"
    );
    assert!(!local_dir.join("to_delete.txt").exists());
    // Untouched local-only, conflict, and unselected files must stay intact!
    assert_eq!(
        fs::read_to_string(local_dir.join("local_only.txt")).unwrap(),
        "local v2 (must stay!)\n"
    );
    assert_eq!(
        fs::read_to_string(local_dir.join("conflict.txt")).unwrap(),
        "head\nretries = 3\ntail\n"
    );
    assert_eq!(
        fs::read_to_string(local_dir.join("unselected.txt")).unwrap(),
        "never sent\n"
    );

    // Selectively advance baseline ONLY for confirmed identical files (`server_new.txt`, `to_delete.txt`).
    // Notice `auto_merge.txt` differs from remote (which still has `title: old`), so only advance
    // entries confirmed identical on both sides!
    let mut confirmed_consistent = BTreeMap::new();
    let confirmed_repo = &applied.confirmed_by_repo[&repo_id];
    confirmed_consistent.insert(
        "server_new.txt".to_owned(),
        confirmed_repo["server_new.txt"].clone(),
    );
    confirmed_consistent.insert("to_delete.txt".to_owned(), None);
    let b_next = ledger
        .advance_baseline_entries(
            &copy_id,
            &repo_id,
            &confirmed_consistent,
            applied.result.new_baseline_snapshot_id.clone().unwrap(),
            None,
            300,
        )
        .unwrap();

    // Re-compare after partial bring-back: `server_new.txt` is Identical, `to_delete.txt` is gone,
    // while `conflict.txt`, `del_mod.txt`, and `local_only.txt` remain visible!
    let local_m2 = scan_directory(&local_dir, &ScanOptions::default()).unwrap();
    let remote_m2 = scan_directory(&remote_task, &ScanOptions::default()).unwrap();
    let cmp2 = compare_workspace(
        &[RepoCompareInput {
            repo_id: repo_id.clone(),
            repo_name: "docs".into(),
            repo_rel_path: ".".into(),
            local_manifest: &local_m2,
            remote_manifest: &remote_m2,
            baseline: Some(&b_next),
            local_blobs: &FsBlobReader::new(local_dir.clone()),
            remote_blobs: &FsBlobReader::new(remote_task.clone()),
            base_blobs: &LedgerBlobReader::new(&ledger),
        }],
        &CompareOptions {
            workspace_copy_id: copy_id.clone(),
            direction: SyncDirection::ToLocal,
            baseline_snapshot_id: Some(b_next.snapshot_id.clone()),
            baseline_label: Some("S43".into()),
            active_write_run_id: None,
            input_pinned: false,
            task_diff: None,
            commit_diff: None,
            push_diff: None,
            bundle_plans: Vec::new(),
            now_ms: 400,
        },
    )
    .unwrap();
    let by_path2: HashMap<&str, _> = cmp2
        .items
        .iter()
        .map(|i| (i.rel_path.as_str(), i))
        .collect();
    assert_eq!(by_path2["server_new.txt"].kind, SyncDiffKind::Identical);
    assert!(!by_path2.contains_key("to_delete.txt"));
    assert_eq!(by_path2["conflict.txt"].kind, SyncDiffKind::TextConflict);
    assert_eq!(by_path2["del_mod.txt"].kind, SyncDiffKind::DeleteModifyConflict);
    assert_eq!(by_path2["local_only.txt"].kind, SyncDiffKind::LocalOnly);

    // Resolve `conflict.txt` cleanly via 3-pane merged text and verify resolve_conflict_item.
    let resolved_item = resolve_conflict_item(
        &cmp2,
        &SyncResolveConflictRequest {
            workspace_copy_id: copy_id.clone(),
            item_id: by_path2["conflict.txt"].item_id.clone(),
            direction: Some(SyncDirection::ToLocal),
            expected_local_revision: cmp2.local_revision.clone(),
            expected_remote_revision: cmp2.remote_revision.clone(),
            resolution: SyncConflictResolution::MergedText {
                text: "head\nretries = 5\ntail\n".into(),
            },
        },
    )
    .unwrap();
    assert_eq!(resolved_item.recommended_action, SyncResolutionAction::UseMerged);
    assert_eq!(
        resolved_item.merged_preview.as_deref(),
        Some("head\nretries = 5\ntail\n")
    );

    // 8. Final invariant: ZERO `.git` anywhere in local, remote, or state directories!
    assert_no_git_anywhere(&tmp.0);
}

#[test]
fn save_copy_never_overwrites_an_existing_target() {
    let tmp = TmpDir::new("save-copy-collision");
    let target = tmp.0.join("target");
    fs::create_dir_all(&target).unwrap();
    fs::write(target.join("draft.remote-copy.txt"), "keep this copy\n").unwrap();

    let repo_id = RepoId::from("docs");
    let mut target_roots = HashMap::new();
    target_roots.insert(repo_id.clone(), target.clone());
    let current_revision = ApplyEngine::compute_combined_revision(
        &target_roots,
        &ScanOptions::default(),
    )
    .unwrap();
    let engine = ApplyEngine::open(tmp.0.join("state")).unwrap();
    let err = engine
        .apply_staged_batch(&StagedBatchRequest {
            request_id: RequestId::from("save-copy-collision"),
            workspace_copy_id: WorkspaceCopyId::from("copy-save-copy"),
            target_side: "local".into(),
            target_roots,
            expected_target_revision: Some(current_revision),
            active_write_blocked: false,
            payloads: vec![StagedFilePayload {
                repo_id,
                rel_path: "draft.txt".into(),
                content: Some(b"source content\n".to_vec()),
                sha256: Some(sha256_hex(b"source content\n")),
                executable: false,
                is_delete: false,
                save_copy_rel_path: Some("draft.remote-copy.txt".into()),
            }],
            create_restore_point: true,
            restore_label: "save copy collision".into(),
            scan_options: ScanOptions::default(),
            fail_after_applied_files: None,
        })
        .unwrap_err();

    assert!(err.message.contains("未覆盖现有文件"));
    assert_eq!(
        fs::read_to_string(target.join("draft.remote-copy.txt")).unwrap(),
        "keep this copy\n"
    );
}
