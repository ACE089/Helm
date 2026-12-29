use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

type Active = Mutex<HashMap<String, Arc<AtomicBool>>>;

fn active_searches() -> &'static Active {
    static ACTIVE: OnceLock<Active> = OnceLock::new();
    ACTIVE.get_or_init(Mutex::default)
}

/// Registered before a search enters the blocking worker pool.
#[derive(Default)]
pub struct Search {
    id: Option<String>,
    stopped: Arc<AtomicBool>,
}

impl Search {
    pub fn new(id: Option<String>) -> Self {
        let search = Self {
            id,
            stopped: Arc::default(),
        };
        if let Some(id) = &search.id {
            if let Some(old) = active_searches()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(id.clone(), search.stopped.clone())
            {
                old.store(true, Ordering::Relaxed);
            }
        }
        search
    }

    pub fn cancel(id: &str) {
        if let Some(flag) = active_searches()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(id)
        {
            flag.store(true, Ordering::Relaxed);
        }
    }

    pub fn cancelled(&self) -> bool {
        self.stopped.load(Ordering::Relaxed)
    }
}

impl Drop for Search {
    fn drop(&mut self) {
        if let Some(id) = &self.id {
            let mut active = active_searches().lock().unwrap_or_else(|e| e.into_inner());
            if active
                .get(id)
                .is_some_and(|flag| Arc::ptr_eq(flag, &self.stopped))
            {
                active.remove(id);
            }
        }
    }
}

#[test]
fn cancellation_only_stops_the_matching_request() {
    let id = "search-test";
    let first = Search::new(Some(id.into()));
    let next = Search::new(Some(id.into()));
    assert!(first.cancelled());
    drop(first);
    assert!(!next.cancelled());
    Search::cancel(id);
    assert!(next.cancelled());
    drop(next);
    assert!(!active_searches().lock().unwrap().contains_key(id));
}
