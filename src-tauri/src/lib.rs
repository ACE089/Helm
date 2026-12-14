pub mod acp;
pub mod cli_env;
pub mod extensions;
mod commit_context;
pub mod git_ops;
pub mod guard;
pub mod history;
pub mod harness;
pub mod protocol;
pub mod provider;
pub mod review_ledger;
pub mod session;
pub mod router;
pub mod worktree;

mod atomic_file;
mod commands;
mod external_links;
mod project_files;
mod terminal;
mod task_notifications;
mod terminal_git;
mod terminal_path;
#[cfg(debug_assertions)]
mod selftest;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::json;
use tauri::{AppHandle, Emitter, Manager, RunEvent};
use tokio::sync::OnceCell;

use commands::AppState;
use guard::{fetch_status, GuardClient};
use protocol::SessionEvent;
use session::{EventSink, SessionManager};

const GUARD_POLL_INTERVAL: Duration = Duration::from_secs(3);

fn projects_root() -> std::path::PathBuf {
    dirs::home_dir().unwrap_or_default().join(".claude/projects")
}

fn spawn_guard_poller(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut last = None;
        loop {
            let guard = app.state::<AppState>().guard.clone();
            let status = fetch_status(&guard).await;
            *app.state::<AppState>().status.lock().unwrap() = Some(status.clone());
            if last.as_ref() != Some(&status) {
                let _ = app.emit("guard-status", &status);
                last = Some(status);
            }
            tokio::time::sleep(GUARD_POLL_INTERVAL).await;
        }
    });
}

pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(terminal::Terminals::default())
        .on_page_load(|view, payload| {
            if view.label() == "main" && payload.event() == tauri::webview::PageLoadEvent::Started {
                view.state::<terminal::Terminals>().stop_all();
            }
        })
        .setup(|app| {
            let handle = app.handle().clone();
            let sink: EventSink = Arc::new(move |tab_id: &str, event: SessionEvent| {
                let _ = handle.emit("session-event", json!({ "tabId": tab_id, "event": event }));
            });
            let state = AppState {
                guard: GuardClient::new(),
                sessions: SessionManager::new(sink.clone()),
                acp: acp::AcpManager::new(sink),
                router: {
                    let directory = app.path().app_data_dir()?;
                    let handle = app.handle().clone();
                    router::Hub::new(directory.join("router-workspaces.json"), Arc::new(move |request| {
                        handle.emit("router-call", request).map_err(|error| error.to_string())
                    }))
                },
                status: Mutex::new(None),
                login_path: OnceCell::new(),
                login_env: OnceCell::new(),
                base_env: std::env::vars().collect::<HashMap<String, String>>(),
                projects_root: projects_root(),
                provider: provider::ProviderStore::production(),
                provider_lock: tokio::sync::Mutex::new(()),
            };
            app.manage(state);
            task_notifications::install(app.handle().clone());
            spawn_guard_poller(app.handle().clone());
            Ok(())
        });
    #[cfg(debug_assertions)]
    let builder = builder.invoke_handler(tauri::generate_handler![
        task_notifications::task_notification,
        task_notifications::task_badge,
        task_notifications::take_task_target,
        terminal_git::terminal_git_context,
        terminal_path::terminal_path_entries,
        terminal::terminal_open,
        terminal::terminal_read,
        terminal::terminal_write,
        terminal::terminal_resize,
        terminal::terminal_close,
        commands::guard_status,
        commands::open_guard_app,
        commands::guard_login_terminal,
        commands::cli_auth_status,
        commands::cli_version,
        commands::router_workspace_default,
        commands::router_workspace_setup,
        commands::router_workspace_validate,
        commands::router_memory,
        commands::router_search_history,
        commands::router_reply,
        commands::start_session,
        commands::send_user_message,
        commands::respond_permission,
        commands::set_permission_mode,
        commands::set_model,
        commands::shell_task,
        commands::interrupt,
        commands::stop_session,
        commands::acp_stop_wait,
        commands::harness_status,
        commands::acp_start,
        commands::acp_prompt,
        commands::acp_respond_permission,
        commands::codex_answer,
        commands::acp_set_config,
        commands::acp_cancel,
        commands::codex_history,
        commands::acp_list_sessions,
        commands::acp_fork_session,
        commands::harness_models,
        commands::harness_usage,
        commands::acp_delete_sessions,
        commands::list_sessions,
        commands::load_session,
        commands::fork_session,
        commands::rewind_session,
        commands::rename_session,
        commands::delete_session,
        commands::list_extensions,
        commands::list_project_files,
        commands::list_workspace_dir,
        commands::search_workspace_files,
        commands::read_workspace_file,
        commands::read_image_file,
        commands::inspect_file,
        commands::open_external,
        commands::provider_state,
        commands::provider_save_profile,
        commands::provider_delete_profile,
        commands::provider_preview,
        commands::provider_apply,
        commands::provider_restore,
        commands::git_workspace_snapshot,
        commands::git_commit_context,
        commands::git_file_diff,
        commands::git_file_action,
        commands::git_commit,
        commands::git_sync,
        commands::review_capture_trees,
        commands::review_tree_diff_files,
        commands::review_tree_file_diff,
        commands::review_restore_tree,
        commands::worktree_candidates,
        commands::worktree_create,
        commands::worktree_status,
        commands::worktree_remove,
        selftest::selftest_plan,
        selftest::selftest_report,
    ]);
    #[cfg(not(debug_assertions))]
    let builder = builder.invoke_handler(tauri::generate_handler![
        task_notifications::task_notification,
        task_notifications::task_badge,
        task_notifications::take_task_target,
        terminal_git::terminal_git_context,
        terminal_path::terminal_path_entries,
        terminal::terminal_open,
        terminal::terminal_read,
        terminal::terminal_write,
        terminal::terminal_resize,
        terminal::terminal_close,
        commands::guard_status,
        commands::open_guard_app,
        commands::guard_login_terminal,
        commands::cli_auth_status,
        commands::cli_version,
        commands::router_workspace_default,
        commands::router_workspace_setup,
        commands::router_workspace_validate,
        commands::router_memory,
        commands::router_search_history,
        commands::router_reply,
        commands::start_session,
        commands::send_user_message,
        commands::respond_permission,
        commands::set_permission_mode,
        commands::set_model,
        commands::shell_task,
        commands::interrupt,
        commands::stop_session,
        commands::acp_stop_wait,
        commands::harness_status,
        commands::acp_start,
        commands::acp_prompt,
        commands::acp_respond_permission,
        commands::codex_answer,
        commands::acp_set_config,
        commands::acp_cancel,
        commands::codex_history,
        commands::acp_list_sessions,
        commands::acp_fork_session,
        commands::harness_models,
        commands::harness_usage,
        commands::acp_delete_sessions,
        commands::list_sessions,
        commands::load_session,
        commands::fork_session,
        commands::rewind_session,
        commands::rename_session,
        commands::delete_session,
        commands::list_extensions,
        commands::list_project_files,
        commands::list_workspace_dir,
        commands::search_workspace_files,
        commands::read_workspace_file,
        commands::read_image_file,
        commands::inspect_file,
        commands::open_external,
        commands::provider_state,
        commands::provider_save_profile,
        commands::provider_delete_profile,
        commands::provider_preview,
        commands::provider_apply,
        commands::provider_restore,
        commands::git_workspace_snapshot,
        commands::git_commit_context,
        commands::git_file_diff,
        commands::git_file_action,
        commands::git_commit,
        commands::git_sync,
        commands::review_capture_trees,
        commands::review_tree_diff_files,
        commands::review_tree_file_diff,
        commands::review_restore_tree,
        commands::worktree_candidates,
        commands::worktree_create,
        commands::worktree_status,
        commands::worktree_remove,
    ]);
    let app = builder
        .build(tauri::generate_context!())
        .expect("error while building Helm");

    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            handle.state::<terminal::Terminals>().stop_all();
            handle.state::<AppState>().router.shutdown();
            handle.state::<AppState>().sessions.stop_all();
            handle.state::<AppState>().acp.stop_all();
        }
    });
}
