use std::sync::Mutex;

const RUNNING_TASKS_REASON: &str = "Helm is running tasks";
const SCHEDULED_MESSAGES_REASON: &str = "Helm is waiting for scheduled messages";

trait PowerBackend: Send + Sync {
    type Token: Send;
    fn begin(&self, reason: &str) -> Option<Self::Token>;
    fn end(&self, token: Self::Token);
}

#[cfg(target_os = "macos")]
mod native {
    use std::ffi::{c_char, c_void, CString};

    use super::PowerBackend;

    extern "C" {
        fn helm_power_begin_activity(reason: *const c_char) -> *mut c_void;
        fn helm_power_end_activity(token: *mut c_void);
    }

    pub(super) struct MacosToken(*mut c_void);

    // SAFETY: NSProcessInfo activity tokens are opaque NSObject references that
    // Foundation documents as thread-safe to end from any thread.
    unsafe impl Send for MacosToken {}

    #[derive(Default)]
    pub(super) struct NativePowerBackend;

    impl PowerBackend for NativePowerBackend {
        type Token = MacosToken;

        fn begin(&self, reason: &str) -> Option<Self::Token> {
            let text = CString::new(reason).ok()?;
            let ptr = unsafe { helm_power_begin_activity(text.as_ptr()) };
            if ptr.is_null() {
                None
            } else {
                Some(MacosToken(ptr))
            }
        }

        fn end(&self, token: Self::Token) {
            unsafe { helm_power_end_activity(token.0) };
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod native {
    use super::PowerBackend;

    #[derive(Default)]
    pub(super) struct NativePowerBackend;

    impl PowerBackend for NativePowerBackend {
        type Token = ();

        fn begin(&self, _reason: &str) -> Option<Self::Token> {
            Some(())
        }

        fn end(&self, _token: Self::Token) {}
    }
}

struct Slots<T> {
    running_tasks: Option<T>,
    scheduled_messages: Option<T>,
}

impl<T> Default for Slots<T> {
    fn default() -> Self {
        Self {
            running_tasks: None,
            scheduled_messages: None,
        }
    }
}

struct PowerGuard<B: PowerBackend> {
    backend: B,
    slots: Mutex<Slots<B::Token>>,
}

impl<B: PowerBackend> PowerGuard<B> {
    fn new(backend: B) -> Self {
        Self {
            backend,
            slots: Mutex::new(Slots::default()),
        }
    }

    fn set_state(&self, running_tasks: bool, scheduled_messages: bool) {
        let mut slots = self.slots.lock().unwrap_or_else(|e| e.into_inner());
        sync_slot(
            &self.backend,
            &mut slots.running_tasks,
            running_tasks,
            RUNNING_TASKS_REASON,
        );
        sync_slot(
            &self.backend,
            &mut slots.scheduled_messages,
            scheduled_messages,
            SCHEDULED_MESSAGES_REASON,
        );
    }

    fn release_all(&self) {
        self.set_state(false, false);
    }
}

fn sync_slot<B: PowerBackend>(
    backend: &B,
    slot: &mut Option<B::Token>,
    enabled: bool,
    reason: &str,
) {
    match (enabled, slot.is_some()) {
        (true, false) => {
            *slot = backend.begin(reason);
        }
        (false, true) => {
            if let Some(token) = slot.take() {
                backend.end(token);
            }
        }
        _ => {}
    }
}

impl<B: PowerBackend> Drop for PowerGuard<B> {
    fn drop(&mut self) {
        self.release_all();
    }
}

pub struct PowerManager(PowerGuard<native::NativePowerBackend>);

impl Default for PowerManager {
    fn default() -> Self {
        Self(PowerGuard::new(native::NativePowerBackend))
    }
}

impl PowerManager {
    pub fn set_state(&self, running_tasks: bool, scheduled_messages: bool) {
        self.0.set_state(running_tasks, scheduled_messages);
    }

    pub fn release_all(&self) {
        self.0.release_all();
    }
}

#[tauri::command]
pub fn set_sleep_prevention(
    power: tauri::State<'_, PowerManager>,
    running_tasks: bool,
    scheduled_messages: bool,
) {
    power.set_state(running_tasks, scheduled_messages);
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use super::{
        PowerBackend, PowerGuard, PowerManager, RUNNING_TASKS_REASON, SCHEDULED_MESSAGES_REASON,
    };

    #[derive(Clone, Default)]
    struct FakeBackend {
        log: Arc<Mutex<Vec<String>>>,
        next_id: Arc<Mutex<usize>>,
    }

    impl FakeBackend {
        fn events(&self) -> Vec<String> {
            self.log.lock().unwrap().clone()
        }
    }

    impl PowerBackend for FakeBackend {
        type Token = (usize, String);

        fn begin(&self, reason: &str) -> Option<Self::Token> {
            let mut next = self.next_id.lock().unwrap();
            *next += 1;
            let id = *next;
            self.log.lock().unwrap().push(format!("begin:{id}:{reason}"));
            Some((id, reason.to_string()))
        }

        fn end(&self, token: Self::Token) {
            self.log
                .lock()
                .unwrap()
                .push(format!("end:{}:{}", token.0, token.1));
        }
    }

    #[test]
    fn manages_independent_assertions_idempotently_and_releases_on_drop() {
        let backend = FakeBackend::default();
        {
            let guard = PowerGuard::new(backend.clone());

            // No-op when already disabled.
            guard.set_state(false, false);
            assert!(backend.events().is_empty());

            // Acquire running tasks assertion; repeated calls are idempotent.
            guard.set_state(true, false);
            guard.set_state(true, false);
            assert_eq!(
                backend.events(),
                vec![format!("begin:1:{RUNNING_TASKS_REASON}")]
            );

            // Acquire scheduled messages assertion independently without disturbing running assertion.
            guard.set_state(true, true);
            assert_eq!(
                backend.events(),
                vec![
                    format!("begin:1:{RUNNING_TASKS_REASON}"),
                    format!("begin:2:{SCHEDULED_MESSAGES_REASON}"),
                ]
            );

            // Release only running tasks assertion; scheduled messages stays active.
            guard.set_state(false, true);
            assert_eq!(
                backend.events(),
                vec![
                    format!("begin:1:{RUNNING_TASKS_REASON}"),
                    format!("begin:2:{SCHEDULED_MESSAGES_REASON}"),
                    format!("end:1:{RUNNING_TASKS_REASON}"),
                ]
            );
        }

        // Dropping PowerGuard releases any remaining assertion automatically.
        assert_eq!(
            backend.events(),
            vec![
                format!("begin:1:{RUNNING_TASKS_REASON}"),
                format!("begin:2:{SCHEDULED_MESSAGES_REASON}"),
                format!("end:1:{RUNNING_TASKS_REASON}"),
                format!("end:2:{SCHEDULED_MESSAGES_REASON}"),
            ]
        );
    }

    #[test]
    fn release_all_ends_both_active_assertions() {
        let backend = FakeBackend::default();
        let guard = PowerGuard::new(backend.clone());
        guard.set_state(true, true);
        guard.release_all();
        guard.release_all();
        assert_eq!(
            backend.events(),
            vec![
                format!("begin:1:{RUNNING_TASKS_REASON}"),
                format!("begin:2:{SCHEDULED_MESSAGES_REASON}"),
                format!("end:1:{RUNNING_TASKS_REASON}"),
                format!("end:2:{SCHEDULED_MESSAGES_REASON}"),
            ]
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn native_macos_power_manager_acquires_and_releases_cleanly() {
        let manager = PowerManager::default();
        manager.set_state(true, false);
        manager.set_state(true, true);
        manager.set_state(false, true);
        manager.release_all();
    }
}
