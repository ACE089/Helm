//! A run owns a separate directory. Keep its result addressable after the
//! executor stops without redirecting a scheduled workflow's input mapping.
use super::ExecRuntime;
use crate::store::now_ms;
use helm_core::protocol::{
    CloudEventPayload, CoreError, SyncBaseline, WorkspaceCopyId, WorkspaceEntryMode, WorkspaceKind,
};
use helm_sync::snapshot::FileSnapshotLedger;

pub(super) fn register(rt: &ExecRuntime) -> Result<Option<WorkspaceCopyId>, CoreError> {
    let Some(source_id) = &rt.version.draft_snapshot.workspace_copy_id else {
        return Ok(None);
    };
    if rt.repos.is_empty()
        || !rt
            .repos
            .iter()
            .any(|r| !r.changed_files.is_empty() || r.commit_oid.is_some())
    {
        return Ok(None);
    }
    let mut ws = rt
        .store
        .get_workspace(source_id)?
        .ok_or_else(|| CoreError::bad_request("未找到任务的输入工作副本"))?;
    let id = WorkspaceCopyId::from(format!("result-{}", rt.run_id));
    ws.workspace_copy_id = id.clone();
    ws.task_title = format!("{} · {}", rt.report.summary.workflow_name, rt.run_id);
    ws.remote_task_path = rt.task_root.to_string_lossy().into_owned();
    ws.active_write_run_id = None;
    ws.input_pinned = false;
    ws.has_unbrought_changes = true;
    ws.created_at_ms = now_ms();
    ws.updated_at_ms = ws.created_at_ms;
    ws.origin_timestamp_ms = rt.report.summary.started_at_ms;
    ws.last_synced_at_ms = None;

    if rt.repos[0].is_git {
        ws.origin_snapshot_id = None;
        ws.entry_mode = WorkspaceEntryMode::StartFromGit;
        ws.repos
            .retain(|r| rt.repos.iter().any(|p| p.repo_id == r.repo_id));
        for repo in &mut ws.repos {
            let prepared = rt
                .repos
                .iter()
                .find(|p| p.repo_id == repo.repo_id)
                .ok_or_else(|| CoreError::bad_request("未找到任务仓库"))?;
            repo.task_abs_path = Some(prepared.task_abs.to_string_lossy().into_owned());
            repo.remote_task_branch = prepared.task_branch.clone();
            repo.baseline_commit = prepared.base_commit_oid.clone();
            repo.baseline_snapshot_id = None;
            repo.remote_changed_count = prepared.changed_files.len() as u32;
            repo.local_changed_count = 0;
            repo.conflict_count = 0;
            repo.sync_state = "uninitialized".into();
            if repo.rel_path == "." {
                ws.remote_task_path = prepared.task_abs.to_string_lossy().into_owned();
            }
        }
        ws.origin_label = "Git · 工作流运行结果".into();
    } else {
        let Some(start) = &rt.report.start_snapshot_id else {
            return Ok(None);
        };
        let ledger = FileSnapshotLedger::open(rt.store.state_dir().join("snapshots"))?;
        let snapshot = ledger
            .load_snapshot(start)?
            .ok_or_else(|| CoreError::bad_request("未找到任务起始快照"))?;
        // Only an acknowledged upload establishes equality with the desktop.
        // A snapshot captured from a remote directory alone cannot do so.
        let shared = ws.origin_snapshot_id.as_ref() == Some(start)
            && matches!(
                ws.entry_mode,
                WorkspaceEntryMode::CreateFromFolder | WorkspaceEntryMode::ContinueInCloud
            )
            && ws.repos.len() == 1
            && ws.repos[0].rel_path == ".";
        let mut common = Vec::new();
        if shared {
            if let Some(previous) = ledger.load_baseline(source_id, &ws.repos[0].repo_id)? {
                // A partial upload only acknowledges the selected, unchanged entries.
                for mut entry in previous.entries {
                    if let Some(item) = snapshot.entries.get(&entry.rel_path) {
                        // Copies can have different modification times.
                        entry.mtime_ms = item.mtime_ms;
                        if item == &entry {
                            common.push(entry);
                        }
                    }
                }
            }
        }
        ws.is_git = false;
        ws.kind = WorkspaceKind::PlainFolder;
        ws.entry_mode = WorkspaceEntryMode::OpenRemoteDir;
        ws.origin_label = format!("工作流运行结果 · {start}");
        ws.origin_snapshot_id = rt.report.end_snapshot_id.clone();
        let repo = ws
            .repos
            .first_mut()
            .ok_or_else(|| CoreError::bad_request("未找到工作副本映射"))?;
        repo.name = ws.project_name.clone();
        repo.rel_path = ".".into();
        repo.local_abs_path = ws.local_root_path.clone();
        repo.remote_abs_path = ws.remote_task_path.clone();
        repo.task_abs_path = Some(ws.remote_task_path.clone());
        repo.is_git = false;
        repo.local_branch = None;
        repo.remote_task_branch = None;
        repo.git_remote_name = None;
        repo.git_remote_url = None;
        repo.push_target_remote = None;
        repo.baseline_commit = None;
        repo.baseline_snapshot_id = (!common.is_empty()).then(|| start.clone());
        repo.local_changed_count = 0;
        repo.remote_changed_count = rt.repos[0].changed_files.len() as u32;
        repo.conflict_count = 0;
        repo.sync_state = "uninitialized".into();
        if !common.is_empty() {
            ledger.save_baseline(&SyncBaseline {
                snapshot_id: start.clone(),
                workspace_copy_id: id.clone(),
                repo_id: repo.repo_id.clone(),
                captured_at_ms: snapshot.created_at_ms,
                git_commit_oid: None,
                entries: common,
            })?;
        }
        ws.repos.truncate(1);
    }
    rt.store.save_workspace(&ws)?;
    rt.store
        .append_event(CloudEventPayload::WorkspaceUpdated { workspace: ws })?;
    Ok(Some(id))
}
