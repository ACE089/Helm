use std::ffi::{c_char, CStr, CString};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Emitter, Manager};

static APP: OnceLock<AppHandle> = OnceLock::new();
static TARGET: Mutex<Option<String>> = Mutex::new(None);

extern "C" {
    fn helm_install_notifications(click: extern "C" fn(*const c_char));
    fn helm_task_notification(key: *const c_char, title: *const c_char, background_only: bool);
}

pub fn install(app: AppHandle) {
    let _ = APP.set(app);
    unsafe { helm_install_notifications(clicked) }
}

extern "C" fn clicked(key: *const c_char) {
    if let Some(app) = APP.get() {
        // The notification delegate keeps the UTF-8 string alive during this call.
        let target = unsafe { CStr::from_ptr(key) }
            .to_string_lossy()
            .into_owned();
        *TARGET.lock().unwrap() = Some(target);
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
        let _ = app.emit("task-click", ());
    }
}

#[tauri::command]
pub fn take_task_target() -> Option<String> {
    TARGET.lock().unwrap().take()
}

#[tauri::command]
pub fn task_badge(window: tauri::WebviewWindow, count: u32) -> Result<(), String> {
    window
        .set_badge_label((count > 0).then(|| count.to_string()))
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn task_notification(key: String, title: String, background_only: bool) {
    if let (Ok(key), Ok(title)) = (CString::new(key), CString::new(title)) {
        unsafe { helm_task_notification(key.as_ptr(), title.as_ptr(), background_only) }
    }
}
