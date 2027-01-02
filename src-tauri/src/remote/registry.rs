//! Persistent Mac-side registry of registered remote hosts.
//!
//! Hosts are keyed strictly by immutable `HostId` UUID (never by mutable SSH
//! aliases, hostnames, or display paths). Remote agent secrets/API keys are
//! NEVER stored here — they live write-only on the target host.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use helm_core::protocol::{
    CloudHost, CloudHostInput, CloudHostPatch, CoreError, HostCapabilities, HostConnectionState,
    HostId, RemotePermissionMode,
};

const REGISTRY_FILENAME: &str = "cloud_hosts_registry.json";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RegistryFile {
    schema: u32,
    hosts: Vec<CloudHost>,
}

pub struct HostRegistry {
    path: PathBuf,
    hosts: Mutex<BTreeMap<String, CloudHost>>,
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

impl HostRegistry {
    pub fn open(app_data_dir: &Path) -> Self {
        let path = app_data_dir.join(REGISTRY_FILENAME);
        let mut map = BTreeMap::new();
        if let Ok(bytes) = fs::read(&path) {
            if let Ok(file) = serde_json::from_slice::<RegistryFile>(&bytes) {
                for mut host in file.hosts {
                    // On cold start, no SSH bridge is connected yet.
                    host.connection_state = HostConnectionState::Disconnected;
                    map.insert(host.host_id.0.clone(), host);
                }
            }
        }
        Self {
            path,
            hosts: Mutex::new(map),
        }
    }

    fn persist_locked(&self, map: &BTreeMap<String, CloudHost>) -> Result<(), CoreError> {
        let hosts: Vec<CloudHost> = map
            .values()
            .cloned()
            .map(|mut h| {
                // Persist disconnected state so restarts never display stale "connected".
                h.connection_state = HostConnectionState::Disconnected;
                h
            })
            .collect();
        let file = RegistryFile { schema: 1, hosts };
        let mut bytes = serde_json::to_vec_pretty(&file)
            .map_err(|e| CoreError::io(format!("序列化主机列表失败：{e}")))?;
        bytes.push(b'\n');
        crate::atomic_file::write_file_atomic(&self.path, &bytes, Some(0o600))
            .map_err(|e| CoreError::io(format!("保存主机列表失败：{e}")))
    }

    pub fn list(&self) -> Vec<CloudHost> {
        let map = self.hosts.lock().unwrap();
        let mut rows: Vec<CloudHost> = map.values().cloned().collect();
        rows.sort_by(|a, b| a.created_at_ms.cmp(&b.created_at_ms).then_with(|| a.label.cmp(&b.label)));
        rows
    }

    pub fn get(&self, host_id: &HostId) -> Option<CloudHost> {
        self.hosts.lock().unwrap().get(host_id.as_str()).cloned()
    }

    pub fn add(&self, input: CloudHostInput) -> Result<CloudHost, CoreError> {
        let label = input.label.trim();
        if label.is_empty() {
            return Err(CoreError::bad_request("主机名称不能为空"));
        }
        let target = input.ssh.ssh_target.trim();
        if target.is_empty() || target.starts_with('-') || target.chars().any(char::is_control) {
            return Err(CoreError::bad_request("SSH 目标地址无效"));
        }
        let ts = now_ms();
        let host_id = HostId::from(format!("host-{}", crate::history::new_uuid_v4()));
        // Decision #10: single-user auto-push MUST default to false.
        let host = CloudHost {
            host_id: host_id.clone(),
            label: label.to_owned(),
            ssh: input.ssh,
            connection_state: HostConnectionState::Disconnected,
            allow_single_user_auto_push: input.allow_single_user_auto_push.unwrap_or(false),
            max_permission_ceiling: input
                .max_permission_ceiling
                .unwrap_or(RemotePermissionMode::Default),
            capabilities: None,
            last_error: None,
            last_connected_at_ms: None,
            last_event_seq: 0,
            created_at_ms: ts,
            updated_at_ms: ts,
        };
        let mut map = self.hosts.lock().unwrap();
        map.insert(host_id.0.clone(), host.clone());
        self.persist_locked(&map)?;
        Ok(host)
    }

    pub fn update(&self, patch: CloudHostPatch) -> Result<CloudHost, CoreError> {
        let mut map = self.hosts.lock().unwrap();
        let Some(existing) = map.get_mut(patch.host_id.as_str()) else {
            return Err(CoreError::new("host_not_found", "未找到指定主机"));
        };
        if let Some(label) = patch.label {
            let trimmed = label.trim();
            if trimmed.is_empty() {
                return Err(CoreError::bad_request("主机名称不能为空"));
            }
            existing.label = trimmed.to_owned();
        }
        if let Some(ssh) = patch.ssh {
            let target = ssh.ssh_target.trim();
            if target.is_empty() || target.starts_with('-') || target.chars().any(char::is_control) {
                return Err(CoreError::bad_request("SSH 目标地址无效"));
            }
            existing.ssh = ssh;
        }
        if let Some(allow) = patch.allow_single_user_auto_push {
            existing.allow_single_user_auto_push = allow;
        }
        if let Some(ceiling) = patch.max_permission_ceiling {
            existing.max_permission_ceiling = ceiling;
        }
        existing.updated_at_ms = now_ms();
        let updated = existing.clone();
        self.persist_locked(&map)?;
        Ok(updated)
    }

    pub fn remove(&self, host_id: &HostId) -> Result<(), CoreError> {
        let mut map = self.hosts.lock().unwrap();
        if map.remove(host_id.as_str()).is_none() {
            return Err(CoreError::new("host_not_found", "未找到指定主机"));
        }
        self.persist_locked(&map)
    }

    pub fn set_connection_state(
        &self,
        host_id: &HostId,
        state: HostConnectionState,
        last_error: Option<String>,
        capabilities: Option<HostCapabilities>,
        connected_at_ms: Option<u64>,
    ) -> Option<CloudHost> {
        let mut map = self.hosts.lock().unwrap();
        let host = map.get_mut(host_id.as_str())?;
        host.connection_state = state;
        host.last_error = last_error;
        if let Some(caps) = capabilities {
            host.capabilities = Some(caps);
        }
        if let Some(ts) = connected_at_ms {
            host.last_connected_at_ms = Some(ts);
        }
        host.updated_at_ms = now_ms();
        let cloned = host.clone();
        let _ = self.persist_locked(&map);
        Some(cloned)
    }

    pub fn advance_event_seq(&self, host_id: &HostId, seq: u64) {
        let mut map = self.hosts.lock().unwrap();
        if let Some(host) = map.get_mut(host_id.as_str()) {
            if seq > host.last_event_seq {
                host.last_event_seq = seq;
                let _ = self.persist_locked(&map);
            }
        }
    }
}
