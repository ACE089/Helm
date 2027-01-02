//! Headless cross-platform core shared between Helm desktop (`src-tauri`),
//! the bidirectional sync engine (`helm-sync`), and the remote daemon (`helm-host`).
//!
//! Zero `tauri` or macOS UI framework dependencies live in this crate.

pub mod commit_prompt;
pub mod headless_ops;
pub mod protocol;
pub mod publish;
pub mod workflow;
