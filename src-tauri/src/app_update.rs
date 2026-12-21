use std::time::Duration;

use serde::Serialize;
use tauri::{ipc::Channel, AppHandle, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::sync::Mutex;

#[derive(Default)]
struct AppUpdate {
    available: Option<Update>,
    installed: Option<String>,
}

#[derive(Serialize)]
pub(crate) struct UpdateInfo {
    version: String,
    installed: bool,
}

pub(crate) fn setup(app: &tauri::App) -> tauri::Result<()> {
    // Only distribution builds have a configured endpoint and public key.
    if app.config().plugins.0.contains_key("updater") {
        app.handle()
            .plugin(tauri_plugin_updater::Builder::new().build())?;
        app.manage(Mutex::new(AppUpdate::default()));
    }
    Ok(())
}

fn release_asset(endpoint: &str, version: &str, url: &str) -> bool {
    let Some(repo) = endpoint.strip_suffix("/releases/latest/download/latest.json") else {
        return false;
    };
    repo.starts_with("https://github.com/")
        && semver::Version::parse(version).is_ok_and(|v| v.pre.is_empty() && v.build.is_empty())
        && url == format!("{repo}/releases/download/v{version}/Helm.app.tar.gz")
}

#[tauri::command]
pub(crate) async fn check_app_update(app: AppHandle) -> Result<Option<UpdateInfo>, ()> {
    let Some(state) = app.try_state::<Mutex<AppUpdate>>() else {
        return Ok(None);
    };
    let mut state = state.lock().await;
    if let Some(version) = &state.installed {
        return Ok(Some(UpdateInfo {
            version: version.clone(),
            installed: true,
        }));
    }
    let updater = app
        .updater_builder()
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|_| ())?;
    let update = updater.check().await.map_err(|_| ())?;
    let config = &app.config().plugins.0["updater"];
    let endpoint = config["endpoints"][0].as_str().ok_or(())?;
    if let Some(candidate) = &update {
        if !release_asset(
            endpoint,
            &candidate.version,
            candidate.download_url.as_str(),
        ) {
            return Err(());
        }
    }
    state.available = update;
    Ok(state.available.as_ref().map(|update| UpdateInfo {
        version: update.version.clone(),
        installed: false,
    }))
}

#[tauri::command]
pub(crate) async fn install_app_update(
    app: AppHandle,
    version: String,
    progress: Channel<u64>,
) -> Result<(), ()> {
    let state = app.try_state::<Mutex<AppUpdate>>().ok_or(())?;
    let mut state = state.lock().await;
    let update = state
        .available
        .as_mut()
        .filter(|u| u.version == version)
        .ok_or(())?;
    update.timeout = Some(Duration::from_secs(600));
    let mut downloaded = 0;
    let mut last = 0;
    update
        .download_and_install(
            |chunk, total| {
                downloaded += chunk as u64;
                if let Some(total) = total.filter(|n| *n > 0) {
                    let percent = (downloaded * 100 / total).min(99);
                    if percent > last {
                        last = percent;
                        let _ = progress.send(percent);
                    }
                }
            },
            || {},
        )
        .await
        .map_err(|_| ())?;
    state.available = None;
    state.installed = Some(version);
    Ok(())
}

#[tauri::command]
pub(crate) async fn restart_after_update(app: AppHandle) -> Result<(), ()> {
    let state = app.try_state::<Mutex<AppUpdate>>().ok_or(())?;
    if state.lock().await.installed.is_none() {
        return Err(());
    }
    // Use the normal exit event so session, router and terminal cleanup still runs.
    app.request_restart();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_accept_the_same_repository_and_stable_release_tag() {
        let feed = "https://github.com/example/app/releases/latest/download/latest.json";
        let asset = "https://github.com/example/app/releases/download/v1.2.3/Helm.app.tar.gz";
        assert!(release_asset(feed, "1.2.3", asset));
        assert!(!release_asset(feed, "1.2.4", asset));
        assert!(!release_asset(
            feed,
            "1.2.3",
            &asset.replace("example", "other")
        ));
        assert!(!release_asset(
            feed,
            "1.2.3",
            &asset.replace("https:", "http:")
        ));
        assert!(!release_asset(
            feed,
            "1.2.3-beta",
            &asset.replace("1.2.3", "1.2.3-beta")
        ));
    }
}
