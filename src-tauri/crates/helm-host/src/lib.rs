//! `helm-host` — Linux headless background daemon, SSH stdio bridge, SQLite WAL state store,
//! DAG workflow executor, background scheduler, approval gate, and sync RPC server.

pub mod agents;
pub mod approvals;
pub mod doctor;
pub mod executor;
pub mod ipc;
pub mod recovery;
pub mod scheduler;
pub mod store;
pub mod sync_rpc;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use tokio::sync::watch;

use helm_core::protocol::CoreError;

use crate::approvals::ApprovalWaiters;
use crate::executor::{RunControls, WorkflowExecutor};
use crate::ipc::{bind_unix_socket, serve_unix_listener, DaemonServer};
use crate::recovery::{recover_on_startup, RecoverySummary};
use crate::scheduler::HostScheduler;
use crate::store::{HostStore, InstanceLock, SOCKET_FILENAME};

/// Resolves the default state directory (`$XDG_STATE_HOME/helm-host` or `$HOME/.local/state/helm-host`).
pub fn default_state_dir() -> PathBuf {
    if let Ok(xdg) = std::env::var("XDG_STATE_HOME") {
        let trimmed = xdg.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("helm-host");
        }
    }
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("/tmp"))
        .join(".local")
        .join("state")
        .join("helm-host")
}

/// Resolves the Unix domain socket path for a given state directory unless explicitly overridden.
pub fn resolve_socket_path(state_dir: &Path, socket_override: Option<&Path>) -> PathBuf {
    socket_override
        .map(Path::to_path_buf)
        .unwrap_or_else(|| state_dir.join(SOCKET_FILENAME))
}

/// Live in-process handle to a started `helm-host` daemon (used by both CLI `daemon` and E2E tests).
pub struct RunningDaemon {
    pub state_dir: PathBuf,
    pub socket_path: PathBuf,
    pub server: Arc<DaemonServer>,
    pub recovery: RecoverySummary,
    _lock: InstanceLock,
    shutdown_tx: watch::Sender<bool>,
    socket_task: tokio::task::JoinHandle<Result<(), CoreError>>,
    scheduler_task: tokio::task::JoinHandle<()>,
}

impl RunningDaemon {
    /// Starts the daemon on `state_dir` / `socket_path`:
    /// 1. Acquires exclusive single-instance `flock` lock (`helm_host.lock`).
    /// 2. Opens SQLite WAL store (`helm_host_state.db`).
    /// 3. Executes startup checkpoint recovery (`recover_on_startup`).
    /// 4. Spawns the background host scheduler & Unix domain socket NDJSON server.
    pub async fn start(
        state_dir: PathBuf,
        socket_override: Option<PathBuf>,
    ) -> Result<Self, CoreError> {
        let lock = InstanceLock::acquire(&state_dir)?;
        let store = HostStore::open(&state_dir)?;
        let recovery = recover_on_startup(&store).await?;

        let waiters = ApprovalWaiters::default();
        let controls = RunControls::default();
        let executor = WorkflowExecutor::new(store.clone(), waiters.clone(), controls.clone());
        let server = Arc::new(DaemonServer::new(
            store.clone(),
            executor.clone(),
            waiters,
            controls,
        ));

        let socket_path = resolve_socket_path(&state_dir, socket_override.as_deref());
        let listener = bind_unix_socket(&socket_path)?;
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let scheduler = HostScheduler::new(store, executor);
        let scheduler_task = scheduler.spawn(shutdown_rx.clone());

        let sock_path_clone = socket_path.clone();
        let srv_clone = Arc::clone(&server);
        let socket_task = tokio::spawn(async move {
            serve_unix_listener(listener, &sock_path_clone, srv_clone, shutdown_rx).await
        });

        Ok(Self {
            state_dir,
            socket_path,
            server,
            recovery,
            _lock: lock,
            shutdown_tx,
            socket_task,
            scheduler_task,
        })
    }

    /// Gracefully stops the listener and scheduler tasks and releases the exclusive lock.
    pub async fn shutdown(self) -> Result<(), CoreError> {
        let _ = self.shutdown_tx.send(true);
        self.server.controls.cancel_all();
        let _ = self.scheduler_task.await;
        match self.socket_task.await {
            Ok(res) => res,
            Err(err) => Err(CoreError::io(format!("daemon socket task panicked: {err}"))),
        }
    }
}
