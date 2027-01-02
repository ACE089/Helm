//! Bidirectional on-demand sync, content-addressed non-Git snapshot ledger,
//! pure-Rust 3-way text merge, Git bundle/draft overlay, and staged atomic
//! apply with restore points & batch recovery journal (M3 & M4).
//!
//! Zero external crates beyond the existing Helm workspace dependencies;
//! M4 (non-Git round-trip) never spawns `git` and never creates `.git`.

pub mod apply;
pub mod diff;
pub mod git_sync;
pub mod manifest;
pub mod merge3;
pub mod snapshot;

pub use apply::{
    ApplyEngine, BatchJournal, StagedBatchOutcome, StagedBatchRequest, StagedFilePayload,
};
pub use diff::{
    compare_workspace, build_sync_preview, resolve_conflict_item, BlobReader, CompareOptions,
    FsBlobReader, LedgerBlobReader, MemoryBlobReader, RepoCompareInput,
};
pub use git_sync::{
    apply_disk_draft_overlay, collect_disk_draft_overlay, compute_git_bundle_plan,
    compute_git_diff_accounting, export_unpushed_bundle, import_bundle_to_task_ref,
    open_in_local_worktree, DraftFileBlob, DuplicateImportGuard, GitBundleTransfer,
    WorktreeImportOutcome,
};
pub use manifest::{
    compute_revision, discover_workspace_repos, is_binary_bytes, scan_directory,
    validate_repo_mappings, DiscoveredWorkspaceRepo, ExclusionKind, GitStateMeta,
    ManifestWarning, ScanOptions, ScannedManifest,
};
pub use merge3::{merge_three_way, ConflictHunk, Merge3Result};
pub use snapshot::{FileSnapshotLedger, SnapshotFileDiff, StoredSnapshot};
