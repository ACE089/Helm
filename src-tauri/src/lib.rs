pub mod acp;
pub mod antigravity_subagents;
pub mod auth_watch;
pub mod cli_env;
pub mod extensions;
mod commit_context;
pub mod git_branches;
mod git_blame;
pub mod git_commits;
pub mod git_ops;
mod git_stash;
mod git_merge;
pub mod guard;
pub mod history;
pub mod harness;
pub mod protocol;
pub mod provider;
pub mod remote;
pub mod review_ledger;
pub mod session;
pub mod router;
pub mod worktree;

mod atomic_file;
mod app_update;
mod code_nav;
mod commands;
mod external_deps;
mod external_links;
mod external_subagent;
#[cfg(test)]
mod runner_bridge_tests;
mod antigravity_skill;
pub mod automations;
mod harness_catalog;
mod harness_update;
#[cfg(target_os = "macos")]
mod macos_glass;
pub mod media;
mod plugins;
mod power;
pub mod preview;
mod file_search;
mod project_files;
mod quota;
mod session_path;
mod task_output;
mod terminal;
mod task_notifications;
mod terminal_git;
mod terminal_path;
mod tps;
mod translation;
mod usage;
mod usage_antigravity;
mod usage_pricing;
#[cfg(debug_assertions)]
mod selftest;

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::json;
use tauri::{AppHandle, Emitter, Manager, RunEvent};
use tokio::sync::{Notify, OnceCell, RwLock};

use commands::AppState;
use guard::GuardClient;
use protocol::SessionEvent;
use session::{EventSink, SessionManager};

const GUARD_POLL_INTERVAL: Duration = Duration::from_secs(3);
const AUTH_WATCH_POLL_INTERVAL: Duration = Duration::from_secs(2);

pub(crate) fn resolve_claude_root(
    value: Option<&std::ffi::OsStr>,
    home: &std::path::Path,
) -> Result<std::path::PathBuf, String> {
    match value.filter(|value| !value.is_empty()) {
        None => Ok(home.join(".claude")),
        Some(value) => {
            let path = std::path::PathBuf::from(value);
            if path.is_absolute() {
                Ok(path)
            } else {
                Err("CLAUDE_CONFIG_DIR 必须是绝对路径，请修正后重新打开 Helm".to_string())
            }
        }
    }
}

pub(crate) fn claude_root() -> std::path::PathBuf {
    let home = dirs::home_dir().unwrap_or_default();
    resolve_claude_root(std::env::var_os("CLAUDE_CONFIG_DIR").as_deref(), &home)
        .unwrap_or_else(|_| home.join(".claude"))
}

fn projects_root() -> std::path::PathBuf {
    claude_root().join("projects")
}

fn spawn_guard_poller(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut last = None;
        let state = app.state::<AppState>();
        loop {
            if let Some(status) = commands::poll_guard(&state, &app, &mut last).await {
                last = Some(status);
                tokio::select! {
                    _ = state.claude_mode_changed.notified() => {}
                    _ = tokio::time::sleep(GUARD_POLL_INTERVAL) => {}
                }
            } else {
                last = None;
                state.claude_mode_changed.notified().await;
            }
        }
    });
}

fn spawn_login_env_prewarm(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let state = app.state::<AppState>();
        commands::prewarm_login_env(&state).await;
    });
}

fn spawn_auth_watcher(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let state = app.state::<AppState>();
        loop {
            tokio::time::sleep(AUTH_WATCH_POLL_INTERVAL).await;
            commands::poll_all_disk_auth(&state, &app);
        }
    });
}

// Hidden webviews may throttle JS timers. Keep one native wait outstanding
// only while a schedule is enabled, realigning to wall time on every tick.
#[tauri::command]
async fn wait_for_schedule_minute() {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    let delay = 60_000 - (now.as_millis() % 60_000) as u64 + 25;
    tokio::time::sleep(Duration::from_millis(delay)).await;
}

pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(terminal::Terminals::default())
        .manage(power::PowerManager::default())
        .manage(harness_catalog::CatalogWatch::default())
        .manage(translation::TranslationJobs::default())
        .register_asynchronous_uri_scheme_protocol(media::MEDIA_SCHEME, |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            let method = request.method().as_str().to_string();
            let token = request.uri().path().trim_start_matches('/').to_string();
            let range = request
                .headers()
                .get(tauri::http::header::RANGE)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            tauri::async_runtime::spawn_blocking(move || {
                let entry = {
                    let state = app.state::<AppState>();
                    let guard = state.media.lock().unwrap();
                    guard.lookup(&token)
                };
                let response = match entry {
                    Some(entry) => media::build_media_response(&entry, &method, range.as_deref()),
                    None => media::not_found_response(),
                };
                responder.respond(response);
            });
        })
        .register_asynchronous_uri_scheme_protocol(preview::PREVIEW_SCHEME, |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            let method = request.method().as_str().to_string();
            let uri_path = request.uri().path().to_string();
            let range = request
                .headers()
                .get(tauri::http::header::RANGE)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            tauri::async_runtime::spawn_blocking(move || {
                let response = match preview::split_request_path(&uri_path) {
                    Some((token, rel_path)) => {
                        let entry = {
                            let state = app.state::<AppState>();
                            let guard = state.preview.lock().unwrap();
                            guard.lookup(token)
                        };
                        match entry {
                            Some(entry) => preview::build_preview_response(
                                &entry,
                                &method,
                                rel_path,
                                range.as_deref(),
                            ),
                            None => preview::not_found_response(),
                        }
                    }
                    None => preview::not_found_response(),
                };
                responder.respond(response);
            });
        })
        .on_page_load(|view, payload| {
            if view.label() == "main" && payload.event() == tauri::webview::PageLoadEvent::Started {
                view.state::<terminal::Terminals>().stop_all();
                view.state::<power::PowerManager>().release_all();
            }
        })
        .setup(|app| {
            app_update::setup(app)?;
            tauri::async_runtime::spawn_blocking(external_subagent::cleanup_stale);
            let home = dirs::home_dir().unwrap_or_default();
            resolve_claude_root(std::env::var_os("CLAUDE_CONFIG_DIR").as_deref(), &home)?;
            let handle = app.handle().clone();
            let sink: EventSink = Arc::new(move |tab_id: &str, event: SessionEvent| {
                let _ = handle.emit("session-event", json!({ "tabId": tab_id, "event": event }));
            });
            let claude_mode_path = app.path().app_data_dir()?.join("claude-mode.json");
            let claude_mode = commands::read_claude_mode(&claude_mode_path);
            let base_env = std::env::vars().collect::<HashMap<String, String>>();
            let projects = projects_root();
            let claude_dir = projects
                .parent()
                .map(std::path::Path::to_path_buf)
                .unwrap_or_else(claude_root);
            let auth_tracker = Arc::new(auth_watch::AuthTracker::new(&base_env, &claude_dir));
            let state = AppState {
                claude_mode_path,
                claude_mode: RwLock::new(claude_mode),
                claude_mode_changed: Notify::new(),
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
                base_env,
                projects_root: projects,
                external_subagent_history: external_subagent::History::new(app.path().app_data_dir()?.join("external-subagents")),
                provider: provider::ProviderStore::production(),
                provider_lock: tokio::sync::Mutex::new(()),
                updating_harnesses: Mutex::new(HashSet::new()),
                auth_tracker,
                media: Mutex::new(media::MediaRegistry::default()),
                preview: Mutex::new(preview::PreviewRegistry::default()),
            };
            app.manage(state);
            let automations_mgr = Arc::new(automations::Automations::new(
                app.path().app_data_dir()?,
                home,
            ));
            automations_mgr.attach_app(app.handle().clone());
            app.manage(automations_mgr);
            let cloud_status_handle = app.handle().clone();
            let cloud_event_handle = app.handle().clone();
            let cloud_mgr = remote::CloudManager::new(
                &app.path().app_data_dir()?,
                Arc::new(move |status| {
                    let _ = cloud_status_handle.emit(
                        helm_core::protocol::commands::CLOUD_HOST_STATUS_EVENT,
                        status,
                    );
                }),
                Arc::new(move |event| {
                    let _ = cloud_event_handle.emit(
                        helm_core::protocol::commands::CLOUD_EVENT_CHANNEL,
                        event,
                    );
                }),
            );
            app.manage(cloud_mgr);
            task_notifications::install(app.handle().clone());
            spawn_guard_poller(app.handle().clone());
            spawn_login_env_prewarm(app.handle().clone());
            spawn_auth_watcher(app.handle().clone());
            Ok(())
        });
    #[cfg(target_os = "macos")]
    let builder = builder
        .manage(macos_glass::MainWindowGlass::default())
        .on_window_event(macos_glass::on_window_event);
    #[cfg(debug_assertions)]
    let builder = builder.invoke_handler(tauri::generate_handler![
        wait_for_schedule_minute,
        power::set_sleep_prevention,
        app_update::check_app_update,
        app_update::install_app_update,
        app_update::restart_after_update,
        task_notifications::task_notification,
        task_notifications::task_badge,
        task_notifications::take_task_target,
        usage::usage_history,
        usage::plugin_usage_history,
        usage_pricing::usage_pricing_catalog,
        terminal_git::terminal_git_context,
        terminal_path::terminal_path_entries,
        terminal::terminal_open,
        terminal::terminal_read,
        terminal::terminal_write,
        terminal::terminal_resize,
        terminal::terminal_shell_editing_state,
        terminal::terminal_close,
        commands::guard_status,
        commands::claude_login_terminal,
        commands::local_claude_bin,
        commands::set_claude_guard_enabled,
        commands::init_claude_mode,
        commands::open_guard_app,
        commands::cli_auth_status,
        commands::cli_version,
        commands::router_workspace_default,
        commands::router_workspace_setup,
        commands::router_workspace_validate,
        commands::router_memory,
        commands::router_search_history,
        commands::cancel_session_history_search,
        commands::router_reply,
        commands::list_slash_commands,
        commands::start_session,
        commands::send_user_message,
        commands::respond_permission,
        commands::set_permission_mode,
        commands::set_model,
        commands::set_fast_mode,
        commands::read_task_output,
        commands::shell_task,
        commands::interrupt,
        commands::stop_session,
        commands::acp_stop_wait,
        commands::harness_status,
        harness_update::harness_check_updates,
        harness_update::harness_run_update,
        harness_update::harness_changelog,
        plugins::plugin_manage,
        commands::acp_start,
        commands::acp_prompt,
        commands::acp_steer,
        commands::acp_respond_permission,
        commands::acp_answer_form,
        commands::codex_answer,
        commands::acp_set_config,
        commands::acp_cancel,
        commands::codex_history,
        commands::acp_list_sessions,
        commands::acp_fork_session,
        commands::codex_revert,
        commands::acp_generate_commit_message,
        commands::acp_cancel_commit_message,
        commands::harness_models,
        commands::harness_catalog,
        commands::watch_harness_catalog,
        commands::harness_usage,
        commands::check_harness_auth,
        commands::acp_delete_sessions,
        commands::list_subagents,
        commands::load_subagent_session,
        commands::get_swarm_board,
        commands::list_sessions,
        commands::load_session,
        commands::resolve_session_path,
        commands::fork_session,
        commands::rewind_session,
        commands::rename_session,
        commands::delete_session,
        commands::antigravity_subagent_history,
        antigravity_skill::antigravity_skill_status,
        antigravity_skill::antigravity_skill_install,
        antigravity_skill::antigravity_skill_uninstall,
        antigravity_skill::builtin_skill_status,
        antigravity_skill::builtin_skill_install,
        antigravity_skill::builtin_skill_uninstall,
        automations::automations_list,
        automations::automations_project_targets,
        automations::automation_save,
        automations::automation_delete,
        automations::automation_trust,
        automations::automation_run,
        automations::automation_stop,
        automations::automation_runs,
        automations::automation_run_output,
        automations::reveal_path,
        commands::list_extensions,
        commands::list_project_files,
        commands::list_workspace_dir,
        commands::cancel_file_search,
        commands::search_workspace_files,
        commands::search_workspace_text,
        commands::search_external_dependencies,
        commands::search_workspace_symbol,
        commands::read_workspace_file,
        commands::write_workspace_file,
        commands::workspace_file_stamps,
        commands::resolve_external_dependency,
        commands::reveal_in_finder,
        commands::read_image_file,
        commands::register_media_file,
        commands::open_media_file,
        commands::copy_image_to_clipboard,
        commands::inspect_file,
        commands::open_external,
        commands::provider_state,
        commands::provider_save_profile,
        commands::provider_delete_profile,
        commands::provider_preview,
        commands::provider_apply,
        commands::provider_restore,
        translation::translation_capabilities,
        translation::translate_thinking,
        translation::cancel_translation,
        commands::git_workspace_snapshot,
        commands::git_workspace_file_statuses,
        commands::git_commit_context,
        commands::git_file_diff,
        commands::git_file_blame,
        commands::git_diff_blame,
        commands::git_diff_context_lines,
        commands::git_file_action,
        commands::git_commit,
        commands::git_sync,
        commands::git_merge,
        commands::git_index_stamps,
        commands::git_stash_list,
        commands::git_stash,
        commands::review_capture_trees,
        commands::review_tree_diff_files,
        commands::review_tree_file_diff,
        commands::review_restore_tree,
        commands::worktree_candidates,
        commands::worktree_create,
        commands::worktree_status,
        commands::worktree_remove,
        commands::git_branches,
        commands::git_prepare_branch,
        commands::git_create_branch,
        commands::git_switch_branch,
        commands::git_merge_preview,
        commands::git_merge_branch,
        commands::git_push_preview,
        commands::git_push_target,
        commands::git_changed_count,
        commands::git_commit_log,
        commands::git_compare_branch,
        commands::git_commit_detail,
        commands::git_reset_commit,
        commands::git_revert_commit,
        commands::set_window_material,
        remote::commands::cloud_list_hosts,
        remote::commands::cloud_add_host,
        remote::commands::cloud_update_host,
        remote::commands::cloud_remove_host,
        remote::commands::cloud_connect_host,
        remote::commands::cloud_disconnect_host,
        remote::commands::cloud_doctor_host,
        remote::commands::cloud_agent_config_status,
        remote::commands::cloud_agent_config_preview,
        remote::commands::cloud_agent_config_apply,
        remote::commands::cloud_agent_redetect,
        remote::commands::cloud_agent_login_start,
        remote::commands::cloud_list_workspaces,
        remote::commands::cloud_get_workspace,
        remote::commands::cloud_create_workspace,
        remote::commands::cloud_update_workspace_mappings,
        remote::commands::cloud_delete_workspace,
        remote::commands::cloud_discover_remote_repos,
        remote::commands::cloud_sync_compare,
        remote::commands::cloud_sync_preview,
        remote::commands::cloud_sync_apply,
        remote::commands::cloud_sync_resolve_conflict,
        remote::commands::cloud_sync_list_restore_points,
        remote::commands::cloud_sync_restore_point,
        remote::commands::cloud_sync_open_in_local_worktree,
        remote::commands::cloud_list_workflows,
        remote::commands::cloud_get_workflow,
        remote::commands::cloud_create_workflow_from_template,
        remote::commands::cloud_save_workflow_draft,
        remote::commands::cloud_validate_workflow,
        remote::commands::cloud_publish_workflow,
        remote::commands::cloud_toggle_workflow_enabled,
        remote::commands::cloud_delete_workflow,
        remote::commands::cloud_run_workflow,
        remote::commands::cloud_cancel_run,
        remote::commands::cloud_list_runs,
        remote::commands::cloud_get_run_report,
        remote::commands::cloud_retry_partial_push,
        remote::commands::cloud_reconcile_request,
        remote::commands::cloud_list_approvals,
        remote::commands::cloud_respond_approval,
        remote::commands::cloud_poll_events,
        selftest::selftest_plan,
        selftest::selftest_report,
    ]);
    #[cfg(not(debug_assertions))]
    let builder = builder.invoke_handler(tauri::generate_handler![
        wait_for_schedule_minute,
        power::set_sleep_prevention,
        app_update::check_app_update,
        app_update::install_app_update,
        app_update::restart_after_update,
        task_notifications::task_notification,
        task_notifications::task_badge,
        task_notifications::take_task_target,
        usage::usage_history,
        usage::plugin_usage_history,
        usage_pricing::usage_pricing_catalog,
        terminal_git::terminal_git_context,
        terminal_path::terminal_path_entries,
        terminal::terminal_open,
        terminal::terminal_read,
        terminal::terminal_write,
        terminal::terminal_resize,
        terminal::terminal_shell_editing_state,
        terminal::terminal_close,
        commands::guard_status,
        commands::claude_login_terminal,
        commands::local_claude_bin,
        commands::set_claude_guard_enabled,
        commands::init_claude_mode,
        commands::open_guard_app,
        commands::cli_auth_status,
        commands::cli_version,
        commands::router_workspace_default,
        commands::router_workspace_setup,
        commands::router_workspace_validate,
        commands::router_memory,
        commands::router_search_history,
        commands::cancel_session_history_search,
        commands::router_reply,
        commands::list_slash_commands,
        commands::start_session,
        commands::send_user_message,
        commands::respond_permission,
        commands::set_permission_mode,
        commands::set_model,
        commands::set_fast_mode,
        commands::read_task_output,
        commands::shell_task,
        commands::interrupt,
        commands::stop_session,
        commands::acp_stop_wait,
        commands::harness_status,
        harness_update::harness_check_updates,
        harness_update::harness_run_update,
        harness_update::harness_changelog,
        plugins::plugin_manage,
        commands::acp_start,
        commands::acp_prompt,
        commands::acp_steer,
        commands::acp_respond_permission,
        commands::acp_answer_form,
        commands::codex_answer,
        commands::acp_set_config,
        commands::acp_cancel,
        commands::codex_history,
        commands::acp_list_sessions,
        commands::acp_fork_session,
        commands::codex_revert,
        commands::acp_generate_commit_message,
        commands::acp_cancel_commit_message,
        commands::harness_models,
        commands::harness_catalog,
        commands::watch_harness_catalog,
        commands::harness_usage,
        commands::check_harness_auth,
        commands::acp_delete_sessions,
        commands::list_subagents,
        commands::load_subagent_session,
        commands::get_swarm_board,
        commands::list_sessions,
        commands::load_session,
        commands::resolve_session_path,
        commands::fork_session,
        commands::rewind_session,
        commands::rename_session,
        commands::delete_session,
        commands::antigravity_subagent_history,
        antigravity_skill::antigravity_skill_status,
        antigravity_skill::antigravity_skill_install,
        antigravity_skill::antigravity_skill_uninstall,
        antigravity_skill::builtin_skill_status,
        antigravity_skill::builtin_skill_install,
        antigravity_skill::builtin_skill_uninstall,
        automations::automations_list,
        automations::automations_project_targets,
        automations::automation_save,
        automations::automation_delete,
        automations::automation_trust,
        automations::automation_run,
        automations::automation_stop,
        automations::automation_runs,
        automations::automation_run_output,
        automations::reveal_path,
        commands::list_extensions,
        commands::list_project_files,
        commands::list_workspace_dir,
        commands::cancel_file_search,
        commands::search_workspace_files,
        commands::search_workspace_text,
        commands::search_external_dependencies,
        commands::search_workspace_symbol,
        commands::read_workspace_file,
        commands::write_workspace_file,
        commands::workspace_file_stamps,
        commands::resolve_external_dependency,
        commands::reveal_in_finder,
        commands::read_image_file,
        commands::register_media_file,
        commands::open_media_file,
        commands::copy_image_to_clipboard,
        commands::inspect_file,
        commands::open_external,
        commands::provider_state,
        commands::provider_save_profile,
        commands::provider_delete_profile,
        commands::provider_preview,
        commands::provider_apply,
        commands::provider_restore,
        translation::translation_capabilities,
        translation::translate_thinking,
        translation::cancel_translation,
        commands::git_workspace_snapshot,
        commands::git_workspace_file_statuses,
        commands::git_commit_context,
        commands::git_file_diff,
        commands::git_file_blame,
        commands::git_diff_blame,
        commands::git_diff_context_lines,
        commands::git_file_action,
        commands::git_commit,
        commands::git_sync,
        commands::git_merge,
        commands::git_index_stamps,
        commands::git_stash_list,
        commands::git_stash,
        commands::review_capture_trees,
        commands::review_tree_diff_files,
        commands::review_tree_file_diff,
        commands::review_restore_tree,
        commands::worktree_candidates,
        commands::worktree_create,
        commands::worktree_status,
        commands::worktree_remove,
        commands::git_branches,
        commands::git_prepare_branch,
        commands::git_create_branch,
        commands::git_switch_branch,
        commands::git_merge_preview,
        commands::git_merge_branch,
        commands::git_push_preview,
        commands::git_push_target,
        commands::git_changed_count,
        commands::git_commit_log,
        commands::git_compare_branch,
        commands::git_commit_detail,
        commands::git_reset_commit,
        commands::git_revert_commit,
        commands::set_window_material,
        remote::commands::cloud_list_hosts,
        remote::commands::cloud_add_host,
        remote::commands::cloud_update_host,
        remote::commands::cloud_remove_host,
        remote::commands::cloud_connect_host,
        remote::commands::cloud_disconnect_host,
        remote::commands::cloud_doctor_host,
        remote::commands::cloud_agent_config_status,
        remote::commands::cloud_agent_config_preview,
        remote::commands::cloud_agent_config_apply,
        remote::commands::cloud_agent_redetect,
        remote::commands::cloud_agent_login_start,
        remote::commands::cloud_list_workspaces,
        remote::commands::cloud_get_workspace,
        remote::commands::cloud_create_workspace,
        remote::commands::cloud_update_workspace_mappings,
        remote::commands::cloud_delete_workspace,
        remote::commands::cloud_discover_remote_repos,
        remote::commands::cloud_sync_compare,
        remote::commands::cloud_sync_preview,
        remote::commands::cloud_sync_apply,
        remote::commands::cloud_sync_resolve_conflict,
        remote::commands::cloud_sync_list_restore_points,
        remote::commands::cloud_sync_restore_point,
        remote::commands::cloud_sync_open_in_local_worktree,
        remote::commands::cloud_list_workflows,
        remote::commands::cloud_get_workflow,
        remote::commands::cloud_create_workflow_from_template,
        remote::commands::cloud_save_workflow_draft,
        remote::commands::cloud_validate_workflow,
        remote::commands::cloud_publish_workflow,
        remote::commands::cloud_toggle_workflow_enabled,
        remote::commands::cloud_delete_workflow,
        remote::commands::cloud_run_workflow,
        remote::commands::cloud_cancel_run,
        remote::commands::cloud_list_runs,
        remote::commands::cloud_get_run_report,
        remote::commands::cloud_retry_partial_push,
        remote::commands::cloud_reconcile_request,
        remote::commands::cloud_list_approvals,
        remote::commands::cloud_respond_approval,
        remote::commands::cloud_poll_events,
    ]);
    let app = builder
        .build(tauri::generate_context!())
        .expect("error while building Helm");

    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            // Disconnect ONLY local SSH bridge clients; remote helm-host daemons stay running.
            handle.state::<Arc<remote::CloudManager>>().disconnect_all_local_bridges();
            handle.state::<power::PowerManager>().release_all();
            handle.state::<terminal::Terminals>().stop_all();
            handle.state::<Arc<automations::Automations>>().stop_all();
            handle.state::<harness_catalog::CatalogWatch>().stop();
            handle.state::<AppState>().router.shutdown();
            handle.state::<AppState>().sessions.stop_all();
            handle.state::<AppState>().acp.stop_all();
        }
    });
}

#[cfg(test)]
mod claude_root_tests {
    use std::ffi::OsStr;
    use std::path::Path;

    use super::resolve_claude_root;

    #[test]
    fn the_config_root_is_absolute_nonempty_or_the_default() {
        let home = Path::new("/Users/tester");
        let default = home.join(".claude");
        assert_eq!(resolve_claude_root(None, home).unwrap(), default);
        assert_eq!(resolve_claude_root(Some(OsStr::new("")), home).unwrap(), default);
        assert_eq!(
            resolve_claude_root(Some(OsStr::new("/Volumes/cfg dir")), home).unwrap(),
            Path::new("/Volumes/cfg dir")
        );
        assert!(resolve_claude_root(Some(OsStr::new("relative/dir")), home).is_err());
        assert!(resolve_claude_root(Some(OsStr::new("~/.claude")), home).is_err());
    }
}
