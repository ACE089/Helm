use std::ffi::{c_char, c_void, CString};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde::Deserialize;
use tauri::{AppHandle, Manager};
use tokio::sync::oneshot;

use super::{
    cancelled, invalid_response, translated_text, CommandError, Language, TranslationRequest,
};

type Callback = extern "C" fn(*mut c_void, i32, *const u8, usize);
type Completion = oneshot::Sender<(i32, String)>;

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

extern "C" {
    fn helm_translation_matches_target(
        text: *const u8,
        text_len: usize,
        language: *const c_char,
    ) -> bool;
    fn helm_apple_translation_languages(context: *mut c_void, callback: Callback);
    fn helm_apple_translation_start(
        id: u64,
        window: *mut c_void,
        text: *const u8,
        text_len: usize,
        language: *const c_char,
        allow_prompt: bool,
        probe_only: bool,
        context: *mut c_void,
        callback: Callback,
    );
    fn helm_apple_translation_cancel(id: u64);
}

extern "C" fn complete(context: *mut c_void, code: i32, bytes: *const u8, len: usize) {
    // The bridge invokes the callback once per call and lends the bytes for its duration.
    let sender = unsafe { Box::from_raw(context.cast::<Completion>()) };
    let text = if bytes.is_null() || len == 0 {
        String::new()
    } else {
        String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(bytes, len) }).into_owned()
    };
    let _ = sender.send((code, text));
}

fn unavailable() -> CommandError {
    CommandError::new("translation_unavailable", "当前系统无法使用 Apple 端侧翻译")
}

pub(super) fn matches_target(request: &TranslationRequest) -> bool {
    let Ok(language) = CString::new(request.target_language.script_code()) else {
        return false;
    };
    unsafe {
        helm_translation_matches_target(
            request.text.as_ptr(),
            request.text.len(),
            language.as_ptr(),
        )
    }
}

pub(super) async fn languages() -> Result<Vec<Language>, CommandError> {
    let (sender, receiver) = oneshot::channel::<(i32, String)>();
    unsafe { helm_apple_translation_languages(Box::into_raw(Box::new(sender)).cast(), complete) };
    let (code, text) = tokio::time::timeout(Duration::from_secs(5), receiver)
        .await
        .map_err(|_| unavailable())?
        .map_err(|_| unavailable())?;
    if code != 0 || text.is_empty() {
        return Err(unavailable());
    }
    Ok(text
        .split(',')
        .filter_map(|code| {
            Language::deserialize(
                serde::de::value::StrDeserializer::<serde::de::value::Error>::new(code),
            )
            .ok()
        })
        .collect())
}

struct CancelOnDrop<'a> {
    app: &'a AppHandle,
    id: u64,
}

impl Drop for CancelOnDrop<'_> {
    fn drop(&mut self) {
        let id = self.id;
        let _ = self
            .app
            .run_on_main_thread(move || unsafe { helm_apple_translation_cancel(id) });
    }
}

pub(super) async fn translate(
    app: &AppHandle,
    request: &TranslationRequest,
) -> Result<String, CommandError> {
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let (sender, receiver) = oneshot::channel::<(i32, String)>();
    let text = request.text.clone();
    let language =
        CString::new(request.target_language.script_code()).map_err(|_| unavailable())?;
    let allow_prompt = request.allow_download_prompt;
    let probe_only = request.probe_only;
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let window = handle
            .get_webview_window("main")
            .and_then(|window| window.ns_window().ok())
            .unwrap_or(std::ptr::null_mut());

        unsafe {
            helm_apple_translation_start(
                id,
                window,
                text.as_ptr(),
                text.len(),
                language.as_ptr(),
                allow_prompt,
                probe_only,
                Box::into_raw(Box::new(sender)).cast(),
                complete,
            );
        }
    })
    .map_err(|_| unavailable())?;
    let _cancel = CancelOnDrop { app, id };
    let timeout = if probe_only {
        Duration::from_secs(10)
    } else {
        Duration::from_secs(300)
    };
    let (code, text) = tokio::time::timeout(timeout, receiver)
        .await
        .map_err(|_| CommandError::new("translation_timeout", "Apple 翻译或语言资源下载超时"))?
        .map_err(|_| unavailable())?;
    match code {
        0 => {
            if probe_only {
                Ok(String::new())
            } else {
                translated_text(text)
            }
        }
        1 => Err(unavailable()),
        2 => Err(CommandError::new(
            "translation_language",
            "Apple 翻译暂不支持这组语言",
        )),
        3 => Err(CommandError::new(
            "translation_language",
            "Apple 翻译无法识别源语言",
        )),
        4 => Err(CommandError::new(
            "translation_service",
            "Apple 翻译失败，请检查系统语言资源",
        )),
        5 => Err(cancelled()),
        6 => Err(CommandError::new(
            "translation_downloading",
            "Apple 翻译语言包正在后台下载",
        )),
        _ => Err(invalid_response()),
    }
}
