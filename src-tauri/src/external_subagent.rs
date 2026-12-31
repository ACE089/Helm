//! A capability scoped to one Helm-managed parent process and its chat tab.
use std::collections::{HashMap, HashSet};
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, BufRead, Read, Seek, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::prelude::*;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{watch, Semaphore};

use crate::protocol::{ImageInput, SessionEvent};
use crate::session::EventSink;

mod images;
pub(crate) use images::cleanup_stale;

pub(crate) const SOCKET_ENV: &str = "HELM_ANTIGRAVITY_SOCKET";
// Codex's default shell environment policy filters names containing TOKEN.
pub(crate) const TOKEN_ENV: &str = "HELM_ANTIGRAVITY_CAPABILITY";
const FRAME_BYTES: usize = 8192;
const HISTORY_BYTES: u64 = 8 * 1024 * 1024;
const HIDDEN_BYTES: u64 = 1024 * 1024;
const HELLO_TIMEOUT: Duration = Duration::from_secs(3);
const MAX_EVENTS_PER_RUN: usize = 1024;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Harness {
    Claude,
    Codex,
}

impl Harness {
    fn directory(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
        }
    }
}

#[derive(Clone)]
pub(crate) struct History {
    root: PathBuf,
    state: Arc<Mutex<HistoryState>>,
}

#[derive(Default)]
struct HistoryState {
    deleted: HashSet<(Harness, String)>,
    runs: HashMap<(Harness, String), HashSet<String>>,
    hidden: Option<HashSet<String>>,
}

impl History {
    pub(crate) fn new(root: PathBuf) -> Self {
        Self {
            root,
            state: Arc::new(Mutex::new(HistoryState::default())),
        }
    }

    fn file(&self, harness: Harness, id: &str) -> PathBuf {
        self.root
            .join(harness.directory())
            .join(format!("{id}.jsonl"))
    }

    fn append(&self, harness: Harness, id: &str, event: &Value) -> io::Result<()> {
        let mut line = serde_json::to_vec(event)?;
        line.push(b'\n');
        let state = self.state.lock().unwrap();
        if state.deleted.contains(&(harness, id.to_owned())) {
            return Ok(());
        }
        let path = self.file(harness, id);
        fs::create_dir_all(path.parent().unwrap())?;
        let mut file = OpenOptions::new()
            .append(true)
            .create(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)?;
        let metadata = file.metadata()?;
        if metadata.is_file() && metadata.len() + line.len() as u64 <= HISTORY_BYTES {
            file.write_all(&line)?;
        }
        Ok(())
    }

    pub(crate) fn delete(&self, harness: Harness, id: &str) -> io::Result<()> {
        if !crate::harness::valid_session_id(id) {
            return Ok(());
        }
        let mut state = self.state.lock().unwrap();
        match fs::remove_file(self.file(harness, id)) {
            Ok(()) => (),
            Err(error) if error.kind() == io::ErrorKind::NotFound => (),
            Err(error) => return Err(error),
        }
        let key = (harness, id.to_owned());
        state.runs.remove(&key);
        state.deleted.insert(key);
        Ok(())
    }

    fn claim_run(&self, harness: Harness, parent: &str, run_id: &str) -> bool {
        let mut state = self.state.lock().unwrap();
        let key = (harness, parent.to_owned());
        if state.deleted.contains(&key) {
            return false;
        }
        let ids = state.runs.entry(key).or_insert_with(|| {
            self.load(harness, parent)
                .unwrap_or_default()
                .iter()
                .filter_map(|event| event["runId"].as_str())
                .filter(|id| valid_id(id))
                .map(str::to_owned)
                .collect()
        });
        reserve_id(ids, run_id)
    }

    pub(crate) fn load(&self, harness: Harness, id: &str) -> io::Result<Vec<Value>> {
        if !crate::harness::valid_session_id(id) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid session ID",
            ));
        }
        let file = match OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(self.file(harness, id))
        {
            Ok(file) if file.metadata()?.is_file() => file,
            Ok(_) => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "invalid subagent history",
                ))
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(error),
        };
        Ok(std::io::BufReader::new(file.take(HISTORY_BYTES))
            .lines()
            .map_while(Result::ok)
            .filter_map(|line| serde_json::from_str(&line).ok())
            .collect())
    }

    fn hidden_file(&self) -> PathBuf {
        self.root.join("hidden-conversations")
    }

    fn load_hidden(&self) -> io::Result<HashSet<String>> {
        let file = match OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(self.hidden_file())
        {
            Ok(file) if file.metadata()?.is_file() => file,
            Ok(_) => return Ok(HashSet::new()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(HashSet::new()),
            Err(error) => return Err(error),
        };
        // Only recent IDs matter, so oversized files keep the tail; the first
        // line there may be cut short and carries no trustworthy ID.
        let oversized = file.metadata()?.len() > HIDDEN_BYTES;
        let mut file = file;
        if oversized {
            file.seek(io::SeekFrom::End(-(HIDDEN_BYTES as i64)))?;
        }
        let mut tail = Vec::new();
        file.take(HIDDEN_BYTES).read_to_end(&mut tail)?;
        Ok(String::from_utf8_lossy(&tail)
            .lines()
            .skip(usize::from(oversized))
            .map(|line| line.trim().to_ascii_lowercase())
            .filter(|line| valid_id(line))
            .collect())
    }

    pub(crate) fn hide(&self, conversation_id: &str) {
        if !valid_id(conversation_id) {
            return;
        }
        let id = conversation_id.to_ascii_lowercase();
        let mut state = self.state.lock().unwrap();
        let hidden = state
            .hidden
            .get_or_insert_with(|| self.load_hidden().unwrap_or_default());
        if hidden.insert(id.clone()) {
            // Losing the record only costs one visible session, so write
            // failures must not disrupt the parent or the running child.
            let appended = fs::create_dir_all(&self.root).and_then(|()| {
                OpenOptions::new()
                    .append(true)
                    .create(true)
                    .mode(0o600)
                    .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
                    .open(self.hidden_file())
                    .and_then(|mut file| writeln!(file, "{id}"))
            });
            let _ = appended;
        }
    }

    pub(crate) fn is_hidden(&self, conversation_id: &str) -> bool {
        let id = conversation_id.to_ascii_lowercase();
        let mut state = self.state.lock().unwrap();
        state
            .hidden
            .get_or_insert_with(|| self.load_hidden().unwrap_or_default())
            .contains(&id)
    }
}

#[derive(Clone, Copy)]
struct Policy {
    bypass: bool,
    revocation: u64,
    interrupted: u64,
    closed: bool,
}

struct SocketDirectory(PathBuf);

impl SocketDirectory {
    fn cleanup(&self) {
        let _ = fs::remove_file(self.0.join("run.sock"));
        let _ = fs::remove_dir(&self.0);
    }
}

impl Drop for SocketDirectory {
    fn drop(&mut self) {
        self.cleanup();
    }
}

struct ListenerState {
    token: String,
    tab_id: String,
    sink: EventSink,
    home: String,
    path: String,
    parent_id: Mutex<Option<String>>,
    run_ids: Mutex<HashSet<String>>,
    images: Mutex<images::Cache>,
    history: Option<(History, Harness)>,
}

pub(crate) struct Bridge {
    socket: PathBuf,
    directory: SocketDirectory,
    state: Arc<ListenerState>,
    policy: watch::Sender<Policy>,
}

impl Bridge {
    pub(crate) fn bind(
        tab_id: String,
        sink: EventSink,
        bypass: bool,
        user_path: Option<&str>,
        history: Option<(History, Harness)>,
    ) -> io::Result<Self> {
        let home = dirs::home_dir()
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "home directory unavailable"))?;
        Self::bind_with_home(tab_id, sink, bypass, user_path, history, home)
    }

    pub(crate) fn bind_with_home(
        tab_id: String,
        sink: EventSink,
        bypass: bool,
        user_path: Option<&str>,
        history: Option<(History, Harness)>,
        home: PathBuf,
    ) -> io::Result<Self> {
        let path = crate::cli_env::build_path(home.to_str(), user_path);
        let path =
            std::env::join_paths(std::env::split_paths(&path).filter(|path| path.is_absolute()))
                .map_err(io::Error::other)?
                .to_string_lossy()
                .into_owned();
        let mut entropy = [0u8; 44];
        File::open("/dev/urandom")?.read_exact(&mut entropy)?;
        // A short directory path fits sockaddr_un on macOS even when TMPDIR is long.
        let dir = Path::new("/tmp").join(format!(
            "helm-agy-{}",
            BASE64_URL_SAFE_NO_PAD.encode(&entropy[..12])
        ));
        DirBuilder::new().mode(0o700).create(&dir)?;
        let directory = SocketDirectory(dir);
        let socket = directory.0.join("run.sock");
        let listener = UnixListener::bind(&socket)?;
        let state = Arc::new(ListenerState {
            token: BASE64_URL_SAFE_NO_PAD.encode(&entropy[12..]),
            tab_id,
            sink,
            path,
            home: home.to_string_lossy().into_owned(),
            parent_id: Mutex::new(None),
            run_ids: Mutex::new(HashSet::new()),
            images: Mutex::default(),
            history,
        });
        let (policy, receiver) = watch::channel(Policy {
            bypass,
            revocation: 0,
            interrupted: 0,
            closed: false,
        });
        tokio::spawn(listen(listener, state.clone(), receiver));
        Ok(Self {
            socket,
            directory,
            state,
            policy,
        })
    }

    pub(crate) fn apply(&self, command: &mut tokio::process::Command) {
        command
            .env(SOCKET_ENV, &self.socket)
            .env(TOKEN_ENV, &self.state.token);
    }

    pub(crate) fn apply_for_launch(
        bridge: Option<&io::Result<Self>>,
        command: &mut tokio::process::Command,
    ) {
        match bridge {
            Some(Ok(bridge)) => bridge.apply(command),
            // Keep the parent chat usable. A requested integration must fail
            // closed instead of silently operating in standalone mode.
            Some(Err(_)) => {
                command.env(SOCKET_ENV, "");
            }
            None => (),
        }
    }

    pub(crate) fn bind_parent(&self, id: &str) {
        if crate::harness::valid_session_id(id) {
            let mut parent = self.state.parent_id.lock().unwrap();
            if parent.is_none() {
                *parent = Some(id.to_owned());
            }
        }
    }

    pub(crate) fn remember_images(&self, images: &[ImageInput]) {
        if !images.is_empty() {
            let mut cache = self.state.images.lock().unwrap();
            if !self.policy.borrow().closed {
                cache.remember(images);
            }
        }
    }

    pub(crate) fn clear_images(&self) {
        *self.state.images.lock().unwrap() = images::Cache::default();
    }

    pub(crate) fn set_bypass(&self, bypass: bool) {
        self.policy.send_modify(|policy| {
            if policy.bypass && !bypass {
                policy.revocation += 1;
            }
            policy.bypass = bypass;
        });
    }

    pub(crate) fn interrupt(&self) {
        self.policy.send_modify(|policy| policy.interrupted += 1);
    }

    pub(crate) fn close(&self) {
        self.policy.send_modify(|policy| policy.closed = true);
        self.clear_images();
        self.directory.cleanup();
    }
}

impl Drop for Bridge {
    fn drop(&mut self) {
        self.close();
    }
}

async fn listen(
    listener: UnixListener,
    state: Arc<ListenerState>,
    mut policy: watch::Receiver<Policy>,
) {
    let connections = Arc::new(Semaphore::new(16));
    loop {
        tokio::select! {
            biased;
            change = policy.changed() => {
                if change.is_err() || policy.borrow().closed { break; }
            }
            result = listener.accept() => {
                let Ok((stream, _)) = result else { break; };
                let Ok(slot) = connections.clone().try_acquire_owned() else { continue; };
                let state = state.clone();
                let policy = policy.clone();
                tokio::spawn(async move {
                    let _slot = slot;
                    connection(stream, &state, policy).await;
                });
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Hello {
    token: String,
    #[serde(rename = "type")]
    kind: String,
    operation: Option<String>,
    pid: Option<u32>,
    run_id: Option<String>,
    name: Option<String>,
    title: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    resume_id: Option<String>,
    image_ids: Option<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "lowercase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Frame {
    Started {
        conversation_id: String,
        task_message: Option<String>,
    },
    Progress {
        activity: Activity,
        step_index: Option<u32>,
        tool_name: Option<String>,
        status: Option<StepStatus>,
        text: Option<String>,
    },
    Finished {
        status: EndStatus,
        conversation_id: Option<String>,
        summary: Option<String>,
    },
}

macro_rules! wire_enum {
    ($name:ident { $($variant:ident => $value:literal),+ $(,)? }) => {
        #[derive(Clone, Copy, Deserialize, PartialEq)]
        enum $name { $(#[serde(rename = $value)] $variant),+ }
        impl $name { fn wire(self) -> &'static str { match self { $(Self::$variant => $value),+ } } }
    };
}
wire_enum!(Activity { Working => "working", Tool => "tool" });
wire_enum!(StepStatus { Running => "running", Completed => "completed", Failed => "failed" });
wire_enum!(EndStatus { Completed => "completed", Failed => "failed", Interrupted => "interrupted" });

fn valid_text(value: &str, max: usize, multiline: bool) -> bool {
    !value.trim().is_empty()
        && value.len() <= max
        && value
            .chars()
            .all(|c| !c.is_control() || (multiline && matches!(c, '\n' | '\r' | '\t')))
}

fn valid_id(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}

fn reserve_id(ids: &mut HashSet<String>, value: &str) -> bool {
    ids.len() < 4096 && ids.insert(value.to_owned())
}

fn authenticated(expected: &str, actual: &str) -> bool {
    expected.len() == actual.len()
        && expected
            .bytes()
            .zip(actual.bytes())
            .fold(0u8, |difference, (a, b)| difference | (a ^ b))
            == 0
}

fn revoked(policy: Policy, granted: Policy) -> bool {
    policy.closed
        || policy.interrupted != granted.interrupted
        || (granted.bypass && policy.revocation != granted.revocation)
}

async fn read_frame<T: serde::de::DeserializeOwned>(
    stream: &mut BufReader<UnixStream>,
) -> Option<T> {
    let mut line = Vec::new();
    // The cap applies before the allocation or parsing of the full frame.
    let len = tokio::io::AsyncReadExt::take(stream, FRAME_BYTES as u64 + 1)
        .read_until(b'\n', &mut line)
        .await
        .ok()?;
    if len > FRAME_BYTES || line.last() != Some(&b'\n') {
        return None;
    }
    serde_json::from_slice(&line).ok()
}

async fn connection(
    stream: UnixStream,
    state: &ListenerState,
    mut policy: watch::Receiver<Policy>,
) {
    let Ok(credentials) = stream.peer_cred() else {
        return;
    };
    if credentials.uid() != unsafe { libc::geteuid() } {
        return;
    }
    let mut stream = BufReader::new(stream);
    let Ok(Some(hello)) =
        tokio::time::timeout(HELLO_TIMEOUT, read_frame::<Hello>(&mut stream)).await
    else {
        return;
    };
    if hello.kind != "hello" || !authenticated(&state.token, &hello.token) {
        return;
    }
    if let Some(pid) = credentials.pid() {
        if hello
            .pid
            .is_some_and(|reported| Some(reported) != u32::try_from(pid).ok())
        {
            return;
        }
    }
    let granted = *policy.borrow_and_update();
    let Some(parent_id) = state.parent_id.lock().unwrap().clone() else {
        return;
    };
    if granted.closed {
        return;
    }
    let listing = hello.operation.as_deref() == Some("images");
    let query = match hello.operation.as_deref() {
        None | Some("run") => false,
        Some("models" | "images") => true,
        Some(_) => return,
    };
    let run = if query {
        if hello.image_ids.is_some() {
            return;
        }
        None
    } else {
        let Some(run_id) = hello.run_id.as_ref().filter(|s| valid_id(s)) else {
            return;
        };
        let Some(name) = hello.name.as_ref().filter(|s| valid_text(s, 120, false)) else {
            return;
        };
        if !hello
            .title
            .as_ref()
            .map_or(true, |s| valid_text(s, 120, false))
            || !hello
                .model
                .as_ref()
                .map_or(true, |s| valid_text(s, 120, false))
            || !hello
                .effort
                .as_ref()
                .map_or(true, |s| valid_text(s, 32, false))
            || !hello.resume_id.as_ref().map_or(true, |s| valid_id(s))
        {
            return;
        }
        let unique = if let Some((history, harness)) = &state.history {
            history.claim_run(*harness, &parent_id, run_id)
        } else {
            reserve_id(&mut state.run_ids.lock().unwrap(), run_id)
        };
        if !unique {
            return;
        }
        let mut update = json!({"runId":run_id,"name":name});
        if let Some(title) = &hello.title {
            update["title"] = json!(title);
        }
        if let Some(model) = &hello.model {
            update["model"] = json!(model);
        }
        if let Some(effort) = &hello.effort {
            update["effort"] = json!(effort);
        }
        Some(update)
    };
    let mut ready = json!({"type":"ready","supportsTaskMessage":!query,"bypass":!query && granted.bypass,"path":state.path,"home":state.home});
    if listing {
        ready["batches"] = state.images.lock().unwrap().list();
    }
    // Keep the guard alive until finished, EOF, cancellation or revocation.
    let (mut pending_images, _files) = if let Some(ids) = hello.image_ids {
        let selection = state.images.lock().unwrap().select(&ids);
        let Some(selection) = selection else { return };
        let digests = selection.digests();
        let Ok(Ok(files)) = tokio::task::spawn_blocking(move || selection.write()).await else {
            return;
        };
        if revoked(*policy.borrow(), granted) {
            return;
        }
        ready["imagePaths"] = json!(files.paths);
        (Some(digests), Some(files))
    } else {
        (None, None)
    };
    let ready = format!("{ready}\n");
    if !matches!(
        tokio::time::timeout(HELLO_TIMEOUT, stream.get_mut().write_all(ready.as_bytes())).await,
        Ok(Ok(()))
    ) {
        return;
    }
    let Some(run) = run else {
        return;
    };
    let mut conversation_id: Option<String> = None;
    for _ in 0..MAX_EVENTS_PER_RUN {
        let read = read_frame::<Frame>(&mut stream);
        tokio::pin!(read);
        let frame = loop {
            tokio::select! {
                biased;
                change = policy.changed() => {
                    if change.is_err() || revoked(*policy.borrow(), granted) { break None; }
                }
                frame = &mut read => break frame,
            }
        };
        let mut update = run.clone();
        match frame {
            Some(Frame::Started {
                conversation_id: id,
                task_message,
            }) if conversation_id.is_none()
                && valid_id(&id)
                && hello
                    .resume_id
                    .as_ref()
                    .map_or(true, |resume| resume == &id) =>
            {
                update["status"] = json!("started");
                if let Some(message) = task_message.filter(|text| valid_text(text, 6144, true)) {
                    update["taskMessage"] = json!(message);
                }
                if let Some(digests) = pending_images.take() {
                    attach_images(&mut update, &digests);
                }
                // Delegated children are Helm-managed work, not resume
                // targets, so keep them off the Antigravity session list.
                if let Some((history, _)) = &state.history {
                    history.hide(&id);
                }
                conversation_id = Some(id);
            }
            Some(Frame::Progress {
                activity,
                step_index,
                tool_name,
                status,
                text,
            }) if conversation_id.is_some()
                && step_index.map_or(true, |index| index <= 10_000)
                && tool_name
                    .as_ref()
                    .map_or(true, |name| valid_text(name, 120, false))
                && text
                    .as_ref()
                    .map_or(true, |text| valid_text(text, 2048, true)) =>
            {
                update["status"] = json!("running");
                update["activity"] = json!(activity.wire());
                if let Some(index) = step_index {
                    update["stepIndex"] = json!(index);
                }
                if let Some(name) = tool_name {
                    update["toolName"] = json!(name);
                }
                if let Some(status) = status {
                    update["stepStatus"] = json!(status.wire());
                }
                if let Some(text) = text {
                    update["text"] = json!(text);
                }
            }
            Some(Frame::Finished {
                status,
                conversation_id: id,
                summary,
            }) if (status != EndStatus::Completed || conversation_id.is_some())
                && id
                    .as_ref()
                    .map_or(true, |id| conversation_id.as_ref() == Some(id))
                && summary
                    .as_ref()
                    .map_or(true, |summary| valid_text(summary, 2048, true)) =>
            {
                update["status"] = json!(status.wire());
                if let Some(digests) = pending_images.take() {
                    attach_images(&mut update, &digests);
                }
                if let Some(summary) = summary {
                    update["summary"] = json!(summary);
                }
                emit(state, &parent_id, conversation_id.as_deref(), update);
                return;
            }
            _ => break,
        }
        emit(state, &parent_id, conversation_id.as_deref(), update);
    }
    let mut update = run;
    update["status"] = json!("interrupted");
    if let Some(digests) = pending_images.take() {
        attach_images(&mut update, &digests);
    }
    emit(state, &parent_id, conversation_id.as_deref(), update);
}

fn attach_images(update: &mut Value, digests: &[String]) {
    if !digests.is_empty() {
        update["imageCount"] = json!(digests.len());
        update["imageDigests"] = json!(digests);
    }
}

fn emit(state: &ListenerState, parent_id: &str, conversation_id: Option<&str>, mut update: Value) {
    update["harness"] = json!("antigravity");
    update["version"] = json!(1);
    update["parentSessionId"] = json!(parent_id);
    if let Some(id) = conversation_id {
        update["conversationId"] = json!(id);
    }
    update["timestampMs"] = json!(crate::provider::now_ms());
    if let Some((history, harness)) = &state.history {
        // Failing to persist must not disrupt the parent or the running child.
        let _ = history.append(*harness, parent_id, &update);
    }
    (state.sink)(&state.tab_id, SessionEvent::ExternalSubagent { update });
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::mpsc;

    async fn send(stream: &mut BufReader<UnixStream>, value: Value) {
        stream
            .get_mut()
            .write_all(format!("{value}\n").as_bytes())
            .await
            .unwrap();
    }

    async fn hello(bridge: &Bridge, token: &str, run_id: &str) -> BufReader<UnixStream> {
        let mut stream = BufReader::new(UnixStream::connect(&bridge.socket).await.unwrap());
        send(
            &mut stream,
            json!({"type":"hello","token":token,"runId":run_id,"name":"Test Child"}),
        )
        .await;
        stream
    }

    async fn receive(stream: &mut BufReader<UnixStream>) -> Option<Value> {
        tokio::time::timeout(Duration::from_secs(3), read_frame(stream))
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn authenticates_scopes_and_revokes_bypass_for_running_child() {
        let (send_event, mut events) = mpsc::unbounded_channel();
        let sink: EventSink =
            Arc::new(move |tab, event| send_event.send((tab.to_owned(), event)).unwrap());
        let bridge = Bridge::bind("example-tab".into(), sink, true, None, None).unwrap();
        bridge.bind_parent("aaaaaaaa-0000-0000-0000-000000000000");
        let mut rejected = hello(&bridge, "wrong", "one").await;
        assert_eq!(receive(&mut rejected).await, None);

        let mut running = hello(&bridge, &bridge.state.token, "one").await;
        let ready = receive(&mut running).await.unwrap();
        assert_eq!(ready["bypass"], true);
        assert!(ready.get("HTTP_PROXY").is_none());
        send(
            &mut running,
            json!({"type":"started","conversationId":"conversation-one"}),
        )
        .await;
        let (tab, event) = tokio::time::timeout(Duration::from_secs(3), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(tab, "example-tab");
        assert!(
            matches!(event, SessionEvent::ExternalSubagent { update } if update["status"] == "started" && update["runId"] == "one")
        );

        let mut duplicate = hello(&bridge, &bridge.state.token, "one").await;
        assert_eq!(receive(&mut duplicate).await, None);
        bridge.set_bypass(false);
        assert_eq!(receive(&mut running).await, None);
        let (_, event) = tokio::time::timeout(Duration::from_secs(3), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(
            matches!(event, SessionEvent::ExternalSubagent { update } if update["status"] == "interrupted")
        );

        let mut replacement = hello(&bridge, &bridge.state.token, "two").await;
        assert_eq!(receive(&mut replacement).await.unwrap()["bypass"], false);
        bridge.close();
        assert_eq!(receive(&mut replacement).await, None);
    }

    #[tokio::test]
    async fn image_files_are_isolated_and_revoked_on_interrupt_or_close() {
        let bridge = Bridge::bind("main".into(), Arc::new(|_, _| {}), false, None, None).unwrap();
        bridge.bind_parent(&crate::history::new_uuid_v4());
        let bytes = vec![0x42; FRAME_BYTES * 3];
        bridge.remember_images(&[ImageInput {
            media_type: "image/png".into(),
            data: BASE64_STANDARD.encode(&bytes),
            label: None,
        }]);
        let id = bridge.state.images.lock().unwrap().list()[0]["imageIds"][0].clone();
        for run in ["interrupt", "close"] {
            let mut stream = BufReader::new(UnixStream::connect(&bridge.socket).await.unwrap());
            send(&mut stream, json!({
                "type":"hello","token":bridge.state.token,"name":"Inspect","runId":run,"imageIds":[id]
            })).await;
            let ready = receive(&mut stream).await.unwrap();
            let path = Path::new(ready["imagePaths"][0].as_str().unwrap());
            assert_eq!(fs::read(path).unwrap(), bytes);
            if run == "interrupt" {
                bridge.interrupt();
            } else {
                bridge.close();
            }
            assert!(receive(&mut stream).await.is_none());
            assert!(!path.parent().unwrap().exists());
        }
        assert_eq!(bridge.state.images.lock().unwrap().list(), json!([]));
    }

    #[test]
    fn hides_delegated_conversations_independently_of_parent_history() {
        struct TestRoot(PathBuf);
        impl Drop for TestRoot {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let root = TestRoot(std::env::temp_dir().join(crate::history::new_uuid_v4()));
        let history = History::new(root.0.clone());
        assert!(!history.is_hidden("conversation-one"));
        history.hide("Conversation-One");
        assert!(history.is_hidden("conversation-one"));
        assert!(history.is_hidden("CONVERSATION-ONE"));

        // A second handle over the same directory sees the persisted ID.
        let reopened = History::new(root.0.clone());
        assert!(reopened.is_hidden("conversation-one"));

        // The hidden list outlives the parent session's own history.
        history
            .delete(Harness::Claude, "aaaaaaaa-0000-0000-0000-000000000000")
            .unwrap();
        assert!(history.is_hidden("conversation-one"));
        assert!(reopened.is_hidden("conversation-one"));

        // Invalid IDs are ignored and duplicates write only one line.
        history.hide("has spaces!");
        history.hide("conversation-one");
        let file = fs::read_to_string(root.0.join("hidden-conversations")).unwrap();
        assert_eq!(file, "conversation-one\n");
    }
}
