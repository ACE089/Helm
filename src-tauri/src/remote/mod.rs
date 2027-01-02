//! Mac-side remote host client, OpenSSH transport, bidirectional sync orchestrator,
//! and Tauri `cloud_*` command bindings.

pub mod client;
pub mod commands;
pub mod registry;
pub mod ssh_transport;
pub mod sync_orchestrator;

pub use client::CloudManager;
pub use ssh_transport::TransportConfig;
