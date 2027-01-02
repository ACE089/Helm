//! Codex app-server speaks its own JSON-RPC protocol. Reuse the tab transport,
//! process lifetime and UI events, keeping wire messages local to this adapter.
use super::*;
use crate::harness::{HarnessModelCapability, HarnessUsage, UsageBucket, UsageGroup};
use crate::protocol::{CommandInfo, LoadedSubagentSession, SubagentSummary};
use std::collections::{HashMap, HashSet};

pub(super) mod commit;
mod title;

#[derive(Default)]
pub(super) struct State {
    cwd: PathBuf,
    title: title::AutoTitle,
    pub(super) commit: commit::LiveCommitState,
    paginated: AtomicBool,
    turn: Mutex<Turn>,
    models: Mutex<Vec<Value>>,
    questions: Mutex<HashMap<String, PendingQuestion>>,
    subagents: Mutex<HashSet<String>>,
}

impl State {
    pub(super) fn new(cwd: PathBuf) -> Self {
        Self { cwd, ..Self::default() }
    }
}

struct PendingQuestion {
    rpc_id: Option<Value>,
    turn_id: String,
    turn_epoch: u64,
    questions: Vec<Value>,
}

static NEXT_QUESTION: AtomicU64 = AtomicU64::new(1);

#[derive(Default)]
struct Turn {
    epoch: u64,
    id: Option<String>,
    cancelled: bool,
    compacting: bool,
    streamed: HashSet<String>,
    dynamic_calls: HashSet<String>,
    question_items: HashSet<String>,
    failed: bool,
    usage: Option<Value>,
    last_total_tokens: Option<u64>,
    turn_input: u64,
    turn_cache_read: u64,
    turn_cache_write: u64,
    turn_output: u64,
    turn_requests: u64,
    tps: crate::tps::CodexTpsTracker,
}

fn initialize() -> Value {
    json!({"clientInfo":{"name":"helm","title":"Helm","version":env!("CARGO_PKG_VERSION")},
        "capabilities":{"experimentalApi":true}})
}

fn items(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn string(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

// Codex includes the reconnect counter in its human-readable error. Send
// only the counters, never the URL or additional diagnostic text.
fn retry_update(error: &Value) -> Value {
    let message = string(&error["message"]);
    let mut event = json!({ "sessionUpdate": "api_retry" });
    if message.to_ascii_lowercase().contains("reconnect") {
        event["error"] = json!("connection");
        if let Some((attempt, limit)) = message.split_whitespace().find_map(|word| {
            let (left, right) = word.trim_matches(|c: char| !c.is_ascii_digit()).split_once('/')?;
            let (attempt, limit) = (left.parse::<u32>().ok()?, right.parse::<u32>().ok()?);
            (attempt > 0 && attempt <= limit).then_some((attempt, limit))
        }) {
            event["attempt"] = json!(attempt);
            event["maxAttempts"] = json!(limit);
        }
    }
    event
}
fn io(e: impl std::fmt::Display) -> SessionError {
    SessionError::Io(e.to_string())
}

// Short-lived metadata calls never start a turn or forward account details.
struct CodexClient {
    child: Child,
    stdin: ChildStdin,
    lines: tokio::io::Lines<BufReader<ChildStdout>>,
    next_id: u64,
}

impl CodexClient {
    async fn connect(launch: &AcpLaunch, cwd: Option<&Path>) -> Result<Self, SessionError> {
        let home = dirs::home_dir().unwrap_or_else(std::env::temp_dir);
        let mut child = spawn(launch, cwd.unwrap_or(&home), false)?;
        let mut stdin = child.stdin.take().unwrap();
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        let stderr = child.stderr.take().unwrap();
        tokio::spawn(read_capped_lines(BufReader::new(stderr), |_| {}));
        let init_res = tokio::time::timeout(Duration::from_secs(15), async {
            list_request(&mut stdin, &mut lines, 1, "initialize", initialize()).await?;
            stdin
                .write_all(b"{\"method\":\"initialized\",\"params\":{}}\n")
                .await
                .map_err(io)
        })
        .await;
        match init_res {
            Ok(Ok(())) => Ok(Self {
                child,
                stdin,
                lines,
                next_id: 2,
            }),
            Ok(Err(err)) => {
                let _ = child.kill().await;
                Err(err)
            }
            Err(_) => {
                let _ = child.kill().await;
                Err(io("读取 Codex 数据超时"))
            }
        }
    }

    async fn request(&mut self, method: &str, params: Value) -> Result<Value, SessionError> {
        let id = self.next_id;
        self.next_id += 1;
        tokio::time::timeout(
            Duration::from_secs(20),
            list_request(&mut self.stdin, &mut self.lines, id, method, params),
        )
        .await
        .map_err(|_| io("读取 Codex 数据超时"))?
    }

    async fn close(mut self) {
        drop(self.stdin);
        if tokio::time::timeout(Duration::from_millis(400), self.child.wait())
            .await
            .is_err()
        {
            let _ = self.child.kill().await;
        }
    }
}

async fn query(
    launch: &AcpLaunch,
    cwd: Option<&Path>,
    method: &str,
    params: Value,
) -> Result<Value, SessionError> {
    let mut client = CodexClient::connect(launch, cwd).await?;
    let result = client.request(method, params).await;
    client.close().await;
    result
}

struct Skill {
    command: CommandInfo,
    path: Option<String>,
}

fn listed_skills(result: &Value) -> impl Iterator<Item = Skill> + '_ {
    items(&result["data"]).iter().flat_map(|entry| items(&entry["skills"]))
        .filter(|skill| skill["enabled"] == true)
        .filter_map(|skill| {
            let mut command = CommandInfo::from_value(skill, None)?;
            command.kind = Some("skill");
            let path = skill["path"].as_str().filter(|path| Path::new(path).is_absolute()).map(str::to_owned);
            Some(Skill { command, path })
        })
}

pub(crate) async fn list_slash_commands(launch: &AcpLaunch, cwd: &Path) -> Result<Vec<CommandInfo>, SessionError> {
    let result = tokio::time::timeout(Duration::from_secs(10),
        query(launch, Some(cwd), "skills/list", json!({"cwds":[cwd],"forceReload":true})),
    ).await.map_err(|_| io("读取 Codex 技能超时"))??;
    Ok(listed_skills(&result).map(|skill| skill.command).collect())
}

async fn live_skills(shared: &Shared) -> Result<Value, RpcError> {
    let cwd = &shared.codex.as_ref().unwrap().cwd;
    shared.metadata_request("skills/list", json!({"cwds":[cwd]})).await
}

pub(super) async fn advertise_skills(shared: &Shared) {
    if let Ok(result) = live_skills(shared).await {
        let commands: Vec<_> = listed_skills(&result).map(|skill| skill.command).collect();
        shared.emit(SessionEvent::AcpUpdate { update: json!({
            "sessionUpdate":"available_commands_update", "availableCommands":commands
        }) });
    }
}

fn path_leaf(path: &str) -> Option<&str> {
    path.trim_end_matches('/')
        .rsplit('/')
        .next()
        .filter(|segment| !segment.is_empty())
}

fn thread_subagent_meta(
    thread: &Value,
) -> (Option<String>, Option<String>, Option<String>, String) {
    let spawn = &thread["source"]["subAgent"]["thread_spawn"];
    let parent_id = thread["parentThreadId"]
        .as_str()
        .or_else(|| spawn["parent_thread_id"].as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let path = spawn["agent_path"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let nickname = thread["agentNickname"]
        .as_str()
        .or_else(|| spawn["agent_nickname"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let role = thread["agentRole"]
        .as_str()
        .or_else(|| spawn["agent_role"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let thread_name = thread["name"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let name = nickname
        .or_else(|| path.as_deref().and_then(path_leaf).map(str::to_owned))
        .or(thread_name)
        .unwrap_or_else(|| "子智能体".to_owned());
    (parent_id, path, role, name)
}

fn map_thread_status(status: &Value) -> &'static str {
    match string(&status["type"]) {
        "active" => "running",
        "systemError" => "failed",
        _ => "completed",
    }
}

fn map_collab_status(status: &str) -> &'static str {
    match status {
        "pendingInit" | "running" => "running",
        "interrupted" => "interrupted",
        "errored" | "notFound" => "failed",
        _ => "completed",
    }
}

fn sec_to_ms(value: &Value) -> Option<u64> {
    value
        .as_i64()
        .filter(|&s| s > 0)
        .map(|s| (s as u64).saturating_mul(1000))
}

fn turn_started_at_ms(turn: &Value) -> Option<u64> {
    turn["startedAtMs"]
        .as_u64()
        .filter(|&ms| ms > 0)
        .or_else(|| sec_to_ms(&turn["startedAt"]))
        .or_else(|| {
            items(&turn["items"])
                .iter()
                .filter_map(|item| item["startedAtMs"].as_u64().filter(|&ms| ms > 0))
                .min()
        })
}

fn turn_completed_duration_ms(turn: &Value) -> Option<u64> {
    if let Some(ms) = turn["durationMs"].as_u64() {
        return Some(ms);
    }
    let (Some(start), Some(end)) = (turn["startedAt"].as_i64(), turn["completedAt"].as_i64())
    else {
        return None;
    };
    (end >= start).then_some(((end - start) as u64).saturating_mul(1000))
}

#[derive(Default)]
struct SubagentTurnTiming {
    completed_duration_ms: u64,
    has_completed_duration: bool,
    active_started_at_ms: Option<u64>,
}

impl SubagentTurnTiming {
    fn record(&mut self, turn: &Value) {
        if string(&turn["status"]) == "inProgress" {
            if let Some(started) = turn_started_at_ms(turn) {
                self.active_started_at_ms = Some(started);
            }
            return;
        }
        if let Some(ms) = turn_completed_duration_ms(turn) {
            self.completed_duration_ms = self.completed_duration_ms.saturating_add(ms);
            self.has_completed_duration = true;
        }
    }

    fn finish(self, thread: &Value, status: &str) -> (Option<u64>, Option<u64>) {
        let duration_ms = self
            .has_completed_duration
            .then_some(self.completed_duration_ms);
        let active_started_at_ms = if status == "running" {
            self.active_started_at_ms.or_else(|| {
                (!self.has_completed_duration)
                    .then(|| sec_to_ms(&thread["createdAt"]))
                    .flatten()
            })
        } else {
            None
        };
        (duration_ms, active_started_at_ms)
    }
}

pub(crate) async fn list_subagents(
    live: Option<&Shared>,
    launch: Option<&AcpLaunch>,
    parent_thread_id: &str,
) -> Result<Vec<SubagentSummary>, SessionError> {
    if !crate::harness::valid_session_id(parent_thread_id) {
        return Err(io("无效的 Codex 会话 ID"));
    }
    let mut client = if live.is_some_and(|s| s.session_id().is_ok()) {
        None
    } else {
        let launch = launch.ok_or_else(|| io("Codex 未就绪"))?;
        Some(CodexClient::connect(launch, None).await?)
    };

    let mut out = Vec::new();
    let mut cursor: Option<String> = None;
    let mut failed = None;

    for _ in 0..8 {
        let params = json!({
            "ancestorThreadId": parent_thread_id,
            "sourceKinds": ["subAgentThreadSpawn"],
            "sortKey": "created_at",
            "sortDirection": "asc",
            "limit": 100,
            "cursor": cursor,
        });
        let res = match (&live, &mut client) {
            (Some(shared), None) => shared
                .request("thread/list", params)
                .await
                .map_err(|e| io(e.message)),
            (_, Some(c)) => c.request("thread/list", params).await,
            _ => unreachable!(),
        };
        let page = match res {
            Ok(page) => page,
            Err(err) => {
                failed = Some(err);
                break;
            }
        };
        for t in items(&page["data"]) {
            if t["source"]["subAgent"]["other"].is_string() {
                continue;
            }
            let Some(id) = t["id"].as_str().filter(|s| !s.is_empty()) else {
                continue;
            };
            let (parent_id, path, role, name) = thread_subagent_meta(t);
            let parent_subagent_id = parent_id.filter(|pid| pid != parent_thread_id);
            let prompt = t["preview"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            out.push(SubagentSummary {
                id: id.to_owned(),
                session_id: id.to_owned(),
                parent_subagent_id,
                tool_use_id: None,
                name,
                path,
                role,
                model: t["model"].as_str().filter(|s| !s.is_empty()).map(str::to_owned),
                effort: t["reasoningEffort"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned),
                status: map_thread_status(&t["status"]).to_owned(),
                created_at_ms: sec_to_ms(&t["createdAt"]),
                updated_at_ms: sec_to_ms(&t["updatedAt"]),
                prompt,
                latest_activity: None,
                inspectable: true,
            });
        }
        let next = page["nextCursor"].as_str().filter(|s| !s.is_empty());
        if next.is_none() || next == cursor.as_deref() {
            break;
        }
        cursor = next.map(str::to_owned);
    }

    if let Some(c) = client {
        c.close().await;
    }
    if let Some(err) = failed {
        return Err(err);
    }
    Ok(out)
}

pub(crate) async fn load_subagent_session(
    live: Option<&Shared>,
    launch: Option<&AcpLaunch>,
    thread_id: &str,
) -> Result<LoadedSubagentSession, SessionError> {
    if !crate::harness::valid_session_id(thread_id) {
        return Err(io("无效的 Codex 子代理线程 ID"));
    }
    let mut client = if live.is_some_and(|s| s.session_id().is_ok()) {
        None
    } else {
        let launch = launch.ok_or_else(|| io("Codex 未就绪"))?;
        Some(CodexClient::connect(launch, None).await?)
    };

    let read_params = json!({"threadId": thread_id, "includeTurns": false});
    let read_res = match (&live, &mut client) {
        (Some(shared), None) => shared
            .request("thread/read", read_params)
            .await
            .map_err(|e| io(e.message)),
        (_, Some(c)) => c.request("thread/read", read_params).await,
        _ => unreachable!(),
    };

    let read_val = match read_res {
        Ok(val) => val,
        Err(err) => {
            if let Some(c) = client {
                c.close().await;
            }
            return Err(err);
        }
    };

    let thread = &read_val["thread"];
    let (parent_id, path, role, name) = thread_subagent_meta(thread);
    let model = thread["model"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let effort = thread["reasoningEffort"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let mut status = map_thread_status(&thread["status"]).to_owned();

    let mut updates = Vec::new();
    let mut timing = SubagentTurnTiming::default();
    let mut cursor = Value::Null;
    let mut seen_users = HashMap::new();
    let mut turn_active = false;
    let mut turn_failed = false;
    let mut turn_interrupted = false;
    let mut failed = None;

    for _ in 0..40 {
        let turns_params = json!({
            "threadId": thread_id,
            "itemsView": "full",
            "sortDirection": "asc",
            "limit": 16,
            "cursor": cursor,
        });
        let page_res = match (&live, &mut client) {
            (Some(shared), None) => shared
                .request("thread/turns/list", turns_params)
                .await
                .map_err(|e| io(e.message)),
            (_, Some(c)) => c.request("thread/turns/list", turns_params).await,
            _ => unreachable!(),
        };
        let page = match page_res {
            Ok(page) => page,
            Err(err) => {
                failed = Some(err);
                break;
            }
        };
        for turn in items(&page["data"]) {
            let turn_key = string(&turn["id"]).to_owned();
            match string(&turn["status"]) {
                "inProgress" => turn_active = true,
                "failed" => turn_failed = true,
                "interrupted" => turn_interrupted = true,
                _ => {}
            }
            timing.record(turn);
            let mut seen_user = seen_users.get(&turn_key).copied().unwrap_or(false);
            let turn_done = turn["status"] != "inProgress";
            for item in items(&turn["items"]) {
                if item["type"] == "userMessage" {
                    updates.extend(user_message_updates(item, seen_user));
                    seen_user = true;
                } else {
                    let item_done = turn_done
                        || !matches!(
                            string(&item["status"]),
                            "inProgress" | "pending" | "running"
                        );
                    item_to_updates(
                        item,
                        item_done,
                        false,
                        Some(thread_id),
                        parent_id.as_deref(),
                        path.as_deref(),
                        &mut updates,
                    );
                }
            }
            seen_users.insert(turn_key, seen_user);
        }
        if !page["nextCursor"].is_string() || page["nextCursor"] == cursor {
            break;
        }
        cursor = page["nextCursor"].clone();
    }

    if let Some(c) = client {
        c.close().await;
    }
    if let Some(err) = failed {
        return Err(err);
    }

    if turn_active {
        status = "running".to_owned();
    } else if turn_failed {
        status = "failed".to_owned();
    } else if turn_interrupted {
        status = "interrupted".to_owned();
    }
    let (duration_ms, active_started_at_ms) = timing.finish(thread, &status);

    Ok(LoadedSubagentSession {
        protocol: "acp".to_owned(),
        subagent_id: thread_id.to_owned(),
        session_id: thread_id.to_owned(),
        name: Some(name),
        path,
        role,
        model,
        effort,
        status: Some(status),
        duration_ms,
        active_started_at_ms,
        revision: None,
        unchanged: None,
        updates,
        claude_lines: Vec::new(),
    })
}

pub async fn history(
    launch: &AcpLaunch,
    ids: Option<Vec<String>>,
    cursor: Option<String>,
    search: Option<String>,
    recent: bool,
) -> Result<Value, SessionError> {
    let params = json!({"sourceKinds":["cli","vscode","appServer"],"currentAccountOnly":true,
        "modelProviders":[],"sortKey":if recent {"created_at"}else{"updated_at"},
        "includedThreadIds":ids,"limit":if recent {16}else{100},"cursor":cursor,"searchTerm":search});
    let result = query(launch, None, "thread/list", params).await?;
    let data: Vec<_> = items(&result["data"]).iter().filter_map(|t| {
        let name = t["name"].as_str().filter(|s| !s.trim().is_empty());
        let title = name.unwrap_or(string(&t["preview"])).trim();
        let source = if t["originator"] == "helm" { "Helm" }
            else if t["source"] == "cli" { "CLI" } else { "Codex" };
        let mut thread = json!({
            "id": t["id"].as_str()?,
            "cwd": t["cwd"].as_str()?,
            "title": title.lines().next().unwrap_or_default().chars().take(160).collect::<String>(),
            "modifiedAtMs": t["updatedAt"].as_i64()?.saturating_mul(1000),
            "source": source
        });
        if name.is_some() {
            thread["customTitle"] = json!(true);
        }
        Some(thread)
    }).collect();
    Ok(json!({"data":data,"nextCursor":result["nextCursor"]}))
}

pub(crate) async fn search_history(
    launch: &AcpLaunch, query: &str, targets: Vec<router::search::Target>,
) -> router::search::ResultSet {
    match_history(launch, query, targets, false, false).await
}

pub(crate) async fn recent_history(
    launch: &AcpLaunch, targets: Vec<router::search::Target>,
) -> router::search::ResultSet {
    match_history(launch, "", targets, true, false).await
}

pub(crate) async fn search_history_full_text(
    launch: &AcpLaunch, query: &str, targets: Vec<router::search::Target>,
) -> router::search::ResultSet {
    match_history(launch, query, targets, false, true).await
}

async fn match_history(
    launch: &AcpLaunch, query: &str, targets: Vec<router::search::Target>, recent: bool, full_text: bool,
) -> router::search::ResultSet {
    use router::search::{codex_turn, Matcher, RecentOrder, ResultSet};

    let mut result = if full_text { ResultSet::full_text() } else { ResultSet::default() };
    if targets.is_empty() { return result; }
    let home = dirs::home_dir().unwrap_or_else(std::env::temp_dir);
    let Ok(mut child) = spawn(launch, &home, false) else {
        result.unavailable = targets.into_iter().map(|target| target.session_id).collect();
        return result;
    };
    let mut stdin = child.stdin.take().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    tokio::spawn(read_capped_lines(BufReader::new(child.stderr.take().unwrap()), |_| {}));
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    let mut initialized = matches!(
        tokio::time::timeout(Duration::from_secs(5), list_request(&mut stdin, &mut lines, 1, "initialize", initialize())).await,
        Ok(Ok(_))
    );
    if initialized {
        initialized = stdin.write_all(b"{\"method\":\"initialized\",\"params\":{}}\n").await.is_ok();
    }
    let mut request_id = 2;
    for target in targets {
        let mut matcher = if recent {
            Matcher::recent(&target.session_id, RecentOrder::NewestFirst)
        } else {
            Matcher::new(query, &target.session_id)
        };
        let mut covered = false;
        if let Some(id) = target.native_id.filter(|id| initialized && crate::harness::valid_session_id(id)) {
            let mut cursor = Value::Null;
            let mut index = 0;
            let mut turn_indices = HashMap::new();
            let mut pages = 0;
            while tokio::time::Instant::now() < deadline {
                let direction = if recent { "desc" } else { "asc" };
                let params = json!({"threadId":id,"sortDirection":direction,"itemsView":"full","limit":8,"cursor":cursor});
                let page = tokio::time::timeout_at(deadline, list_request(
                    &mut stdin, &mut lines, request_id, "thread/turns/list", params,
                )).await;
                request_id += 1;
                let Ok(Ok(page)) = page else { break; };
                for turn in items(&page["data"]) {
                    let turn_index = (!recent).then(|| {
                        *turn_indices.entry(string(&turn["id"]).to_owned()).or_insert_with(|| {
                            let next = index;
                            index += 1;
                            next
                        })
                    });
                    codex_turn(&mut matcher, turn, turn_index);
                }
                if recent {
                    // The newest page may contain partial turns or only tool output.
                    pages += 1;
                    covered = page["data"].is_array();
                    if matcher.has_recent_context() || pages == 3 { break; }
                }
                if !page["nextCursor"].is_string() {
                    covered = true;
                    break;
                }
                if page["nextCursor"] == cursor { break; }
                cursor = page["nextCursor"].clone();
            }
        }
        result.collect(target.session_id, covered, matcher.finish());
    }
    let _ = child.kill().await;
    result
}

pub async fn fork(launch: &AcpLaunch, cwd: &Path, id: &str, last_turn: Option<&str>) -> Result<String, SessionError> {
    let mut params = json!({"threadId":id,"cwd":cwd,"threadSource":"helm","excludeTurns":true});
    if let Some(turn_id) = last_turn {
        params["lastTurnId"] = json!(turn_id);
    }
    let result = query(
        launch,
        Some(cwd),
        "thread/fork",
        params,
    )
    .await?;
    result["thread"]["id"]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| io("Codex 未返回分叉 ID"))
}

fn is_codex_thread_absent(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("no rollout found for thread id")
        || lower.contains("no rollout found for conversation id")
        || lower.contains("thread not found:")
        || lower.contains("thread is not persisted and cannot be deleted:")
        || lower.contains("thread_store_not_found")
}

fn is_codex_delete_unsupported(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower == "method not found"
        || lower.contains("unknown variant `thread/delete`")
        || lower.contains("unknown method `thread/delete`")
}

async fn list_attached_thread_ids(
    client: &mut CodexClient,
    parent_thread_id: &str,
) -> Result<Vec<String>, SessionError> {
    let mut out = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..8 {
        let page = client
            .request(
                "thread/list",
                json!({
                    "attachedToThreadId": parent_thread_id,
                    "limit": 100,
                    "cursor": cursor,
                }),
            )
            .await?;
        for thread in items(&page["data"]) {
            if let Some(id) = thread["id"].as_str().filter(|id| !id.is_empty()) {
                if !out.iter().any(|existing| existing == id) {
                    out.push(id.to_owned());
                }
            }
        }
        let next = page["nextCursor"].as_str().filter(|s| !s.is_empty());
        if next.is_none() || next == cursor.as_deref() {
            break;
        }
        cursor = next.map(str::to_owned);
    }
    Ok(out)
}

async fn delete_one_thread(client: &mut CodexClient, thread_id: &str) -> Result<(), SessionError> {
    match client
        .request("thread/delete", json!({"threadId": thread_id}))
        .await
    {
        Ok(_) => Ok(()),
        Err(err) => {
            let message = err.to_string();
            if is_codex_thread_absent(&message) {
                return Ok(());
            }
            if is_codex_delete_unsupported(&message) {
                return Err(io("当前 Codex CLI 版本不支持永久删除会话，请先更新 Codex CLI"));
            }
            if message.to_ascii_lowercase().contains("attached thread") {
                let attached = list_attached_thread_ids(client, thread_id).await.unwrap_or_default();
                if !attached.is_empty() {
                    match client
                        .request(
                            "thread/delete",
                            json!({"threadId": thread_id, "savedSideChatIds": attached}),
                        )
                        .await
                    {
                        Ok(_) => return Ok(()),
                        Err(retry_err) if is_codex_thread_absent(&retry_err.to_string()) => {
                            return Ok(());
                        }
                        Err(_) => {
                            for side_id in &attached {
                                match client
                                    .request("thread/delete", json!({"threadId": side_id}))
                                    .await
                                {
                                    Ok(_) => {}
                                    Err(side_err) if is_codex_thread_absent(&side_err.to_string()) => {}
                                    Err(side_err) => return Err(side_err),
                                }
                            }
                            return match client
                                .request("thread/delete", json!({"threadId": thread_id}))
                                .await
                            {
                                Ok(_) => Ok(()),
                                Err(final_err) if is_codex_thread_absent(&final_err.to_string()) => {
                                    Ok(())
                                }
                                Err(final_err) => Err(final_err),
                            };
                        }
                    }
                }
            }
            Err(err)
        }
    }
}

pub async fn delete_sessions(
    launch: &AcpLaunch,
    session_ids: &[String],
) -> Result<usize, SessionError> {
    if session_ids
        .iter()
        .any(|id| !crate::harness::valid_session_id(id))
    {
        return Err(io("无效的会话 ID"));
    }
    if session_ids.is_empty() {
        return Ok(0);
    }
    let mut client = CodexClient::connect(launch, None).await?;
    let mut deleted = 0usize;
    let mut failure = None;
    for id in session_ids {
        match delete_one_thread(&mut client, id).await {
            Ok(()) => deleted += 1,
            Err(err) => {
                failure = Some(err);
                break;
            }
        }
    }
    client.close().await;
    match failure {
        Some(err) => Err(err),
        None => Ok(deleted),
    }
}

fn model_list(result: &Value) -> Vec<Value> {
    let mut rows: Vec<_> = items(&result["data"])
        .iter()
        .filter(|m| m["hidden"] != true && m["model"].is_string())
        .cloned()
        .collect();
    rows.sort_by_key(|m| m["isDefault"] != true);
    rows
}
fn levels(m: &Value) -> Vec<String> {
    items(&m["supportedReasoningEfforts"])
        .iter()
        .filter_map(|e| e["reasoningEffort"].as_str().map(str::to_owned))
        .collect()
}
fn supports_fast(m: &Value) -> bool {
    items(&m["serviceTiers"])
        .iter()
        .any(|t| string(&t["id"]).eq_ignore_ascii_case("fast"))
        || items(&m["additionalSpeedTiers"])
            .iter()
            .any(|t| t.as_str().is_some_and(|s| s.eq_ignore_ascii_case("fast")))
        || m["defaultServiceTier"]
            .as_str()
            .is_some_and(|s| s.eq_ignore_ascii_case("fast"))
}
pub async fn models(launch: &AcpLaunch) -> Result<Vec<HarnessModelCapability>, SessionError> {
    let result = query(launch, None, "model/list", json!({"limit":100})).await?;
    Ok(model_list(&result)
        .iter()
        .map(|m| HarnessModelCapability {
            id: string(&m["model"]).into(),
            name: string(&m["displayName"]).into(),
            thought_levels: levels(m),
            default_effort: m["defaultReasoningEffort"].as_str().map(str::to_owned),
            supports_fast: supports_fast(m),
        })
        .collect())
}

pub async fn usage(launch: &AcpLaunch) -> Result<HarnessUsage, SessionError> {
    usage_with_account(launch).await.map(|(usage, _)| usage)
}

pub async fn usage_with_account(
    launch: &AcpLaunch,
) -> Result<(HarnessUsage, Option<String>), SessionError> {
    parse_usage_with_account(&query(launch, None, "account/rateLimits/read", json!({})).await?)
}

pub async fn account_hash(launch: &AcpLaunch) -> Option<String> {
    let result = query(launch, None, "account/read", json!({})).await.ok()?;
    let account = &result["account"];
    let mut parts = Vec::new();
    if let Some(kind) = account["type"].as_str() {
        parts.push(format!("type={kind}"));
    }
    if let Some(email) = account["email"].as_str() {
        parts.push(format!("email={email}"));
    }
    if let Some(plan) = account["planType"].as_str() {
        parts.push(format!("plan={plan}"));
    }
    if let Some(ws) = account["workspaceName"].as_str() {
        parts.push(format!("ws={ws}"));
    }
    if let Some(uid) = result["userId"].as_str() {
        parts.push(format!("uid={uid}"));
    }
    if parts.is_empty() {
        return Some(crate::auth_watch::hash_identity("codex:account_read", "signed_out"));
    }
    Some(crate::auth_watch::hash_identity(
        "codex:account_read",
        &parts.join("|"),
    ))
}

fn format_codex_window(minutes: u64, key: &str) -> (String, Option<String>) {
    match minutes {
        0 => match key {
            "primary" => ("主要额度".to_owned(), Some("primary".into())),
            "secondary" => ("次要额度".to_owned(), Some("secondary".into())),
            _ => (key.to_owned(), None),
        },
        300 => ("5 小时额度".to_owned(), Some("5h".into())),
        10080 => ("每周额度".to_owned(), Some("weekly".into())),
        1440 => ("每日额度".to_owned(), Some("mins:1440".into())),
        n if n > 1440 && n % 10080 == 0 => {
            (format!("{} 周额度", n / 10080), Some(format!("mins:{n}")))
        }
        n if n > 1440 && n % 1440 == 0 => {
            (format!("{} 天额度", n / 1440), Some(format!("mins:{n}")))
        }
        n if n > 1440 => {
            let days = n / 1440;
            let rem_hours = (n % 1440) / 60;
            let rem_mins = n % 60;
            let label = if rem_hours > 0 {
                format!("{days} 天 {rem_hours} 小时额度")
            } else if rem_mins > 0 {
                format!("{days} 天 {rem_mins} 分钟额度")
            } else {
                format!("{days} 天额度")
            };
            (label, Some(format!("mins:{n}")))
        }
        n if n >= 60 => {
            let hours = n / 60;
            let rem_mins = n % 60;
            let label = if rem_mins == 0 {
                format!("{hours} 小时额度")
            } else {
                format!("{hours} 小时 {rem_mins} 分钟额度")
            };
            (label, Some(format!("mins:{n}")))
        }
        n => (format!("{n} 分钟额度"), Some(format!("mins:{n}"))),
    }
}

#[cfg(test)]
pub(super) fn parse_usage(result: &Value) -> Result<HarnessUsage, SessionError> {
    parse_usage_with_account(result).map(|(usage, _)| usage)
}

pub(super) fn parse_usage_with_account(
    result: &Value,
) -> Result<(HarnessUsage, Option<String>), SessionError> {
    let mut limits: Vec<_> = result["rateLimitsByLimitId"]
        .as_object()
        .into_iter()
        .flat_map(|o| o.values())
        .collect();
    if limits.is_empty() {
        limits.push(&result["rateLimits"]);
    }
    let mut groups = vec![];
    for limit in limits {
        let id = limit["limitId"].as_str().unwrap_or("codex");
        let mut buckets = vec![];
        for key in ["primary", "secondary"] {
            let w = &limit[key];
            let Some(used) = w["usedPercent"].as_f64() else {
                continue;
            };
            let minutes = w["windowDurationMins"].as_u64().unwrap_or_default();
            let (name, window) = format_codex_window(minutes, key);
            buckets.push(UsageBucket {
                id: format!("{id}-{key}"),
                name,
                window,
                remaining_fraction: (1. - used / 100.).clamp(0., 1.),
                reset_time: w["resetsAt"]
                    .as_i64()
                    .filter(|&s| s > 0)
                    .map(|s| s.to_string()),
            });
        }
        if !buckets.is_empty() {
            let group_name = limit["limitName"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(if id.eq_ignore_ascii_case("codex") {
                    "Codex"
                } else {
                    id
                });
            groups.push(UsageGroup {
                name: group_name.into(),
                description: None,
                buckets,
            });
        }
    }
    if groups.is_empty() {
        return Err(io("当前 Codex 账号未提供额度数据"));
    }
    let account_hash = result["accountId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|id| crate::auth_watch::hash_identity("codex:rate_limits", id));
    Ok((HarnessUsage { groups }, account_hash))
}

fn permissions(mode: &str) -> Result<Value, RpcError> {
    Ok(match mode {
        "review" => {
            json!({"sandbox":"workspace-write","approvalPolicy":"on-request","approvalsReviewer":"auto_review"})
        }
        "ask" => {
            json!({"sandbox":"workspace-write","approvalPolicy":"on-request","approvalsReviewer":"user"})
        }
        "full" => {
            json!({"sandbox":"danger-full-access","approvalPolicy":"never","approvalsReviewer":"user"})
        }
        "custom" => json!({}),
        _ => return Err(RpcError::io("未知的 Codex 权限模式")),
    })
}

fn config(
    models: &[Value],
    model: &str,
    effort: &str,
    mode: &str,
    collaboration: &str,
    service_tier: &str,
) -> Vec<Value> {
    let choices: Vec<_> = models
        .iter()
        .map(|m| json!({"value":m["model"],"name":m["displayName"]}))
        .collect();
    let selected = models.iter().find(|m| m["model"] == model);
    let supported = selected.map(levels).unwrap_or_default();
    let effort = if supported.iter().any(|e| e == effort) {
        effort
    } else {
        selected
            .map(|m| string(&m["defaultReasoningEffort"]))
            .unwrap_or("")
    };
    let efforts: Vec<_> = supported
        .iter()
        .map(|e| json!({"value":e,"name":e}))
        .collect();
    let mut out = vec![
        json!({"id":"mode","name":"权限","currentValue":mode,"options":[]}),
        json!({"id":"model","name":"模型","currentValue":model,"options":choices}),
        json!({"id":"thought_level","name":"推理强度","currentValue":effort,"options":efforts}),
        json!({"id":"collaboration","name":"协作模式","currentValue":collaboration,"options":[{"value":"default","name":"默认","description":"直接处理任务"},{"value":"plan","name":"规划","description":"先澄清需求并制订计划"}]}),
    ];
    if selected.is_some_and(supports_fast) {
        let tier = if service_tier.eq_ignore_ascii_case("fast") { "fast" } else { "default" };
        out.push(json!({
            "id": "service_tier",
            "name": "快速模式",
            "category": "service_tier",
            "currentValue": tier,
            "options": [
                {"value": "default", "name": "标准"},
                {"value": "fast", "name": "快速"}
            ]
        }));
    }
    out
}

async fn fetch_models(shared: &Shared) -> Result<Vec<Value>, RpcError> {
    let models = model_list(&shared.request("model/list", json!({"limit":100})).await?);
    if models.is_empty() {
        return Err(RpcError::io("Codex 未返回可用模型，请检查登录状态"));
    }
    Ok(models)
}

pub(super) async fn start(shared: &Shared, args: AcpStartArgs) -> Result<(), RpcError> {
    shared.request("initialize", initialize()).await?;
    shared
        .write(&json!({"method":"initialized","params":{}}))
        .await
        .map_err(|_| RpcError::io("Codex 初始化失败"))?;
    let choice = |id: &str| {
        args.initial_config
            .iter()
            .find(|c| c.config_id == id)
            .map(|c| c.value.as_str())
    };
    let router = shared.router.as_ref();
    let mode = if router.is_some() { "router" } else { choice("mode").unwrap_or("review") };
    let collaboration = choice("collaboration").unwrap_or("default");
    if !matches!(collaboration, "default" | "plan") {
        return Err(RpcError::io("未知的 Codex 协作模式"));
    }
    let side = args.tab_id.starts_with("btw:");
    let mut params = if router.is_some() {
        let loaded = shared.request("config/read", json!({"cwd":args.cwd})).await?;
        let mut config = json!({
            "web_search":"disabled",
            "features":{
                "shell_tool":false, "unified_exec":false, "shell_snapshot":false,
                "hooks":false, "apps":false, "multi_agent":false, "multi_agent_v2":false,
                "code_mode":false, "computer_use":false, "browser_use":false,
                "browser_use_external":false, "image_generation":false, "view_image":false,
                "skip_host_skill_discovery":true, "skill_mcp_dependency_install":false,
            },
            "project_doc_max_bytes":0,
            "permissions":{"helm_router":{"filesystem":{":root":"deny"},"network":{"enabled":false}}},
        });
        for key in ["mcp_servers", "plugins"] {
            let disabled: serde_json::Map<String, Value> = loaded["config"][key].as_object().into_iter()
                .flat_map(|items| items.keys()).map(|name| (name.clone(), json!({"enabled":false}))).collect();
            config[key] = Value::Object(disabled);
        }
        let instructions = router::system_instructions();
        json!({"permissions":"helm_router","approvalPolicy":"never","approvalsReviewer":"user",
            "baseInstructions":instructions,"developerInstructions":instructions,"config":config})
    } else {
        permissions(mode)?
    };
    params["cwd"] = json!(args.cwd);
    let method = if let Some(id) = &args.resume_session_id {
        params["threadId"] = json!(id);
        params["excludeTurns"] = json!(true);
        if side {
            "thread/fork"
        } else {
            "thread/resume"
        }
    } else {
        "thread/start"
    };
    if method != "thread/resume" {
        params["threadSource"] = json!("helm");
        params["ephemeral"] = json!(side);
        if router.is_some() {
            params["dynamicTools"] = json!(router::tool_specs().into_iter().map(|mut spec| {
                spec["type"] = json!("function");
                spec["deferLoading"] = json!(false);
                spec
            }).collect::<Vec<_>>());
        }
    }
    // With no override a resume uses the thread's own model. Only start
    // replay once both requests succeed, even if responses arrive out of order.
    let requested_fast = router.is_none()
        && choice("service_tier").is_some_and(|v| v.eq_ignore_ascii_case("fast"));
    let (models, result) = if method == "thread/resume" && choice("model").is_none() && router.is_none() {
        if requested_fast {
            params["serviceTier"] = json!("fast");
        }
        tokio::try_join!(fetch_models(shared), shared.request(method, params))?
    } else {
        let models = fetch_models(shared).await?;
        let target_model = if let Some(model) = choice("model") {
            if !models.iter().any(|m| m["model"] == model) {
                return Err(RpcError::io("当前 Codex 账号不支持所选模型，请重新选择模型"));
            }
            params["model"] = json!(model);
            models.iter().find(|m| m["model"] == model)
        } else if method == "thread/start" {
            // The user's global default may be unavailable for this account.
            params["model"] = models[0]["model"].clone();
            models.first()
        } else {
            None
        };
        if requested_fast && target_model.is_none_or(supports_fast) {
            params["serviceTier"] = json!("fast");
        }
        (models, shared.request(method, params).await?)
    };
    let default = &models[0];
    let session_id = result["thread"]["id"]
        .as_str()
        .ok_or_else(|| RpcError::io("Codex 未返回会话 ID"))?
        .to_string();
    if let Some(router) = router {
        if result["approvalPolicy"] != "never" || result.pointer("/activePermissionProfile/id").and_then(Value::as_str) != Some("helm_router")
            || result.pointer("/sandbox/type").and_then(Value::as_str) != Some("readOnly")
            || result.pointer("/sandbox/networkAccess").and_then(Value::as_bool) != Some(false) {
            return Err(RpcError::io("Codex 未应用 Router 的只读权限，已停止启动"));
        }
        router.save_native_id(&session_id).map_err(RpcError::io)?;
    }
    *shared.session_id.lock().unwrap() = Some(session_id.clone());
    if let Some(bridge) = &shared.subagent { bridge.bind_parent(&session_id); }
    let state = shared.codex.as_ref().unwrap();
    state.paginated.store(!side && result["thread"]["historyMode"] == "paginated", Ordering::SeqCst);
    if method == "thread/start" && !side && router.is_none() && string(&result["thread"]["name"]).trim().is_empty() {
        state.title.prepare(&models);
    }
    let loaded = method == "thread/resume" && !args.resume_without_replay;
    if loaded {
        let mut cursor = Value::Null;
        let mut last_turn = String::new();
        let mut seen_users = std::collections::HashMap::new();
        loop {
            let params = json!({
                "threadId": session_id, "itemsView": "full", "limit": 8,
                "sortDirection": "asc", "cursor": cursor
            });
            let page = shared.request("thread/turns/list", params).await?;
            for turn in items(&page["data"]) {
                let turn_key = string(&turn["id"]).to_string();
                if !last_turn.is_empty() && last_turn != turn_key {
                    state.mark_turn(shared, &last_turn);
                    last_turn.clear();
                }
                let mut seen_user = seen_users.get(&turn_key).copied().unwrap_or(false);
                for item in items(&turn["items"]) {
                    if item["type"] == "userMessage" {
                        emit_user_message(shared, item, seen_user);
                        seen_user = true;
                    } else {
                        emit_item(shared, item, true, false);
                    }
                }
                if seen_user && turn["status"] != "inProgress" {
                    last_turn = turn_key.clone();
                }
                seen_users.insert(turn_key, seen_user);
            }
            if !page["nextCursor"].is_string() || page["nextCursor"] == cursor {
                break;
            }
            cursor = page["nextCursor"].clone();
        }
        state.mark_turn(shared, &last_turn);
    }
    let selected = models
        .iter()
        .find(|m| m["model"] == result["model"])
        .unwrap_or(default);
    let model = string(&selected["model"]);
    let effort = choice("thought_level").unwrap_or_else(|| {
        if method == "thread/resume" && result["model"] == model {
            string(&result["reasoningEffort"])
        } else {
            string(&selected["defaultReasoningEffort"])
        }
    });
    let service_tier = if supports_fast(selected) {
        choice("service_tier")
            .map(|v| if v.eq_ignore_ascii_case("fast") { "fast" } else { "default" })
            .unwrap_or_else(|| {
                if result["serviceTier"].as_str().is_some_and(|v| v.eq_ignore_ascii_case("fast"))
                    || (method != "thread/resume"
                        && selected["defaultServiceTier"]
                            .as_str()
                            .is_some_and(|v| v.eq_ignore_ascii_case("fast")))
                {
                    "fast"
                } else {
                    "default"
                }
            })
    } else {
        "default"
    };
    let mut options = config(&models, model, effort, mode, collaboration, service_tier);
    if router.is_some() { options.retain(|option| option["id"].as_str().is_some_and(router_config)); }
    let supports_images = models
        .iter()
        .find(|m| m["model"] == model)
        .map_or(true, |m| {
            items(&m["inputModalities"]).iter().any(|v| v == "image")
        });
    *shared.codex.as_ref().unwrap().models.lock().unwrap() = models;
    shared.config.lock().unwrap().0 = options.clone();
    shared.emit(SessionEvent::AcpReady {
        session_id,
        loaded,
        agent_name: Some("Codex".into()),
        agent_version: result["thread"]["cliVersion"].as_str().map(str::to_owned),
        config_options: json!(options),
        supports_images,
        auto_compact_override: None,
    });
    shared.ready.send_replace(ReadyState::Ready);
    Ok(())
}

async fn update_side_permissions(shared: &Shared, value: &str) -> Result<(), SessionError> {
    if shared.in_flight.load(Ordering::SeqCst) {
        return Err(io("当前轮次结束后可切换权限模式"));
    }
    let session_id = shared.session_id()?;
    // Resolve the selected policy through app-server itself, including custom
    // profiles and workspace rules. No prompt is sent to this temporary thread.
    let mut params = permissions(value).map_err(|error| io(error.message))?;
    params["cwd"] = json!(shared.codex.as_ref().unwrap().cwd);
    params["ephemeral"] = json!(true);
    params["threadSource"] = json!("helm");
    if let Some(model) = shared.config.lock().unwrap().0.iter().find(|option| option["id"] == "model") {
        params["model"] = model["currentValue"].clone();
    }
    let resolved = shared.request("thread/start", params).await.map_err(|error| io(error.message))?;
    let temporary_id = resolved["thread"]["id"].as_str().filter(|id| !id.is_empty() && *id != session_id)
        .ok_or_else(|| io("Codex 未返回独立的临时权限会话"))?;
    let settings = (|| {
        if resolved["thread"]["ephemeral"] != true {
            return Err(io("Codex 未确认临时权限会话"));
        }
        let approval = resolved.get("approvalPolicy").filter(|value| !value.is_null())
            .ok_or_else(|| io("Codex 未返回审批设置"))?;
        let reviewer = resolved.get("approvalsReviewer").filter(|value| !value.is_null())
            .ok_or_else(|| io("Codex 未返回审批方式"))?;
        if value != "custom" {
            let expected = permissions(value).map_err(|error| io(error.message))?;
            let sandbox = if value == "full" { "dangerFullAccess" } else { "workspaceWrite" };
            if *approval != expected["approvalPolicy"] || *reviewer != expected["approvalsReviewer"]
                || resolved["sandbox"]["type"] != sandbox
            {
                return Err(io("Codex 未应用所选权限模式"));
            }
        }
        let mut settings = json!({"threadId":session_id,"approvalPolicy":approval,"approvalsReviewer":reviewer});
        if let Some(profile) = resolved["activePermissionProfile"]["id"].as_str().filter(|id| !id.is_empty()) {
            settings["permissions"] = json!(profile);
        } else {
            settings["sandboxPolicy"] = resolved.get("sandbox").filter(|value| value.is_object())
                .ok_or_else(|| io("Codex 未返回沙箱设置"))?.clone();
        }
        Ok::<_, SessionError>(settings)
    })();
    shared.request("thread/unsubscribe", json!({"threadId":temporary_id})).await
        .map_err(|error| io(error.message))?;
    shared.request("thread/settings/update", settings?).await.map_err(|error| io(error.message))?;
    Ok(())
}

pub(super) async fn set_config(shared: &Shared, id: &str, value: &str) -> Result<(), SessionError> {
    let side_permission = id == "mode" && shared.tab_id.starts_with("btw:");
    if side_permission {
        update_side_permissions(shared, value).await?;
    }
    let mut cfg = shared.config.lock().unwrap();
    let Some(opt) = cfg.0.iter_mut().find(|o| o["id"] == id) else {
        return Err(io("无效的 Codex 设置"));
    };
    if !side_permission && !items(&opt["options"]).iter().any(|o| o["value"] == value) {
        return Err(io("当前模型不支持此选项"));
    }
    opt["currentValue"] = json!(value);
    let models = shared.codex.as_ref().unwrap().models.lock().unwrap();
    let selected = |id: &str| cfg.0.iter().find(|option| option["id"] == id)
        .map(|option| string(&option["currentValue"])).unwrap_or_default();
    let mut options = config(
        &models,
        selected("model"),
        selected("thought_level"),
        selected("mode"),
        selected("collaboration"),
        selected("service_tier"),
    );
    if shared.router.is_some() { options.retain(|option| option["id"].as_str().is_some_and(router_config)); }
    cfg.0 = options;
    shared.emit(SessionEvent::AcpConfig {
        config_options: json!(cfg.0),
    });
    Ok(())
}

fn prompt_input(text: &str, images: &[ImageInput]) -> Vec<Value> {
    let mut input = Vec::new();
    if !text.is_empty() {
        input.push(json!({"type":"text","text":text}));
    }
    for image in images {
        if let Some(anchor) = crate::protocol::image_anchor_text(image) {
            input.push(json!({"type":"text","text":anchor}));
        }
        let url = format!("data:{};base64,{}", image.media_type, image.data);
        input.push(json!({"type":"image", "url":url}));
    }
    input
}

async fn user_prompt_input(shared: &Shared, text: &str, images: &[ImageInput]) -> Vec<Value> {
    let Some(slash_text) = text.strip_prefix('/').filter(|_| shared.router.is_none()) else {
        return prompt_input(text, images);
    };
    let Some(name) = slash_text.split(char::is_whitespace).next().filter(|name| !name.is_empty()) else {
        return prompt_input(text, images);
    };
    let Ok(result) = live_skills(shared).await else {
        return prompt_input(text, images);
    };
    let Some(skill) = listed_skills(&result).find(|skill| skill.command.name == name) else {
        return prompt_input(text, images);
    };
    let mut input = prompt_input(&format!("${slash_text}"), images);
    if let Some(path) = skill.path {
        input.push(json!({"type":"skill","name":name,"path":path}));
    }
    input
}

pub(super) async fn steer(shared: &Shared, session_id: String, text: &str, images: &[ImageInput]) -> Result<(), SessionError> {
    let turn_id = {
        let turn = shared.codex.as_ref().unwrap().turn.lock().unwrap();
        if !shared.in_flight.load(Ordering::SeqCst) || turn.cancelled {
            return Err(SessionError::Refused("当前没有进行中的轮次".into()));
        }
        turn.id.clone().ok_or_else(|| SessionError::Refused("当前轮次仍在启动".into()))?
    };
    if let Some(router) = &shared.router {
        router.steer_turn()?;
    }
    shared.request("turn/steer", json!({
        "threadId": session_id, "expectedTurnId": turn_id, "input": user_prompt_input(shared, text, images).await,
    })).await.map_err(|error| SessionError::Refused(error.message))?;
    if let Some(bridge) = &shared.subagent { bridge.remember_images(images); }
    Ok(())
}

pub(super) async fn prompt(
    shared: Arc<Shared>,
    session_id: String,
    text: &str,
    images: &[ImageInput],
) -> Result<(), SessionError> {
    let state = shared.codex.as_ref().unwrap();
    let epoch = {
        let mut turn = state.turn.lock().unwrap();
        let epoch = turn.epoch + 1;
        *turn = Turn {
            epoch,
            ..Turn::default()
        };
        epoch
    };
    if text.trim() == "/compact" && images.is_empty() && shared.router.is_none() {
        state.turn.lock().unwrap().compacting = true;
        // The reply only acknowledges the request. Progress and termination
        // arrive as normal turn notifications, including cancellation.
        if let Err(e) = shared.request("thread/compact/start", json!({"threadId":session_id})).await {
            shared.in_flight.store(false, Ordering::SeqCst);
            return Err(io(e.message));
        }
        return Ok(());
    }
    let input = user_prompt_input(&shared, text, images).await;
    let mut params = json!({"threadId":session_id,"input":input});
    let options = shared.config.lock().unwrap().0.clone();
    let mut collaboration = "default";
    let mut service_tier: Option<&str> = None;
    for opt in &options {
        let v = string(&opt["currentValue"]);
        if !v.is_empty() {
            match string(&opt["id"]) {
                "model" => params["model"] = json!(v),
                "thought_level" => params["effort"] = json!(v),
                "collaboration" => collaboration = v,
                "service_tier" => service_tier = Some(v),
                _ => (),
            }
        }
    }
    if let Some(tier) = service_tier {
        params["serviceTier"] = if tier.eq_ignore_ascii_case("fast") {
            json!("fast")
        } else {
            Value::Null
        };
    }
    if !matches!(collaboration, "default" | "plan") {
        shared.in_flight.store(false, Ordering::SeqCst);
        return Err(io("未知的 Codex 协作模式"));
    }
    params["collaborationMode"] = json!({"mode":collaboration,
        "settings":{"model":params["model"].clone(),"reasoning_effort":params["effort"].clone(),"developer_instructions":null}});
    let rx = shared
        .begin_request("turn/start", params)
        .await
        .map_err(|e| {
            shared.in_flight.store(false, Ordering::SeqCst);
            io(e.message)
        })?;
    let originals = shared.subagent.as_ref().map(|_| images.to_vec());
    tokio::spawn(async move {
        match rx.await {
            Ok(Ok(r)) => {
                if let (Some(bridge), Some(images)) = (&shared.subagent, originals) {
                    bridge.remember_images(&images);
                }
                let state = shared.codex.as_ref().unwrap();
                let cancel = {
                    let mut turn = state.turn.lock().unwrap();
                    if turn.epoch != epoch
                        || !shared.in_flight.load(Ordering::SeqCst)
                        || turn.id.is_some()
                    {
                        return;
                    }
                    turn.id = r["turn"]["id"].as_str().map(str::to_owned);
                    turn.cancelled
                };
                if cancel {
                    let _ = state.cancel(&shared, session_id).await;
                }
            }
            Ok(Err(e)) => {
                let state = shared.codex.as_ref().unwrap();
                {
                    let mut turn = state.turn.lock().unwrap();
                    if turn.epoch != epoch {
                        return;
                    }
                    turn.failed = true;
                    if let Some(router) = &shared.router { router.end_turn(); }
                    state.clear_questions(&shared, false);
                }
                shared.in_flight.store(false, Ordering::SeqCst);
                shared.emit_error("prompt", e);
            }
            Err(_) => (),
        }
    });
    Ok(())
}

impl State {
    fn mark_turn(&self, shared: &Shared, id: &str) {
        if !id.is_empty() {
            update(shared, json!({"sessionUpdate":"codex_turn", "turnId":id,
                "canRevert":self.paginated.load(Ordering::SeqCst)}));
        }
    }

    pub(super) async fn revert(&self, shared: &Shared, thread: &str, before: &str) -> Result<(), SessionError> {
        if !self.paginated.load(Ordering::SeqCst) || before.is_empty() {
            return Err(io("只有持久化的分页会话支持撤回"));
        }
        shared.request("thread/revert", json!({"threadId":thread,"beforeTurnId":before}))
            .await.map_err(|e| io(e.message))?;
        if let Some(bridge) = &shared.subagent { bridge.clear_images(); }
        self.clear_questions(shared, false);
        Ok(())
    }
}

fn turn_plan_update(params: &Value) -> Option<Value> {
    let entries = params["plan"].as_array()?.iter().map(|step| {
        let status = match step["status"].as_str()? {
            "inProgress" => "in_progress",
            "pending" => "pending",
            "completed" => "completed",
            _ => return None,
        };
        Some(json!({"content": step["step"].as_str()?, "status": status}))
    }).collect::<Option<Vec<_>>>()?;
    Some(json!({"sessionUpdate":"plan", "entries":entries, "explanation":params["explanation"]}))
}

fn update(shared: &Shared, value: Value) {
    shared.emit(SessionEvent::AcpUpdate { update: value })
}
fn chunk(shared: &Shared, kind: &str, text: &str) {
    if !text.is_empty() {
        update(
            shared,
            json!({"sessionUpdate":kind,"content":{"type":"text","text":text}}),
        )
    }
}

// Codex Desktop stores answers to a question prompt as a wrapped user message.
fn question_reply(text: &str) -> Option<String> {
    #[derive(serde::Deserialize)]
    struct Reply {
        question: String,
        answer: String,
    }

    let body = text
        .trim()
        .strip_prefix("<send_user_message_question_reply>")?
        .strip_suffix("</send_user_message_question_reply>")?;
    let replies: Vec<Reply> = serde_json::from_str(body).ok()?;
    if replies.is_empty()
        || replies
            .iter()
            .any(|r| r.question.trim().is_empty() || r.answer.trim().is_empty())
    {
        return None;
    }
    Some(
        replies
            .iter()
            .map(|r| format!("问：{}\n答：{}", r.question, r.answer))
            .collect::<Vec<_>>()
            .join("\n\n"),
    )
}

fn parse_image_data_url(url: &str) -> Option<(&str, &str)> {
    let rest = url.strip_prefix("data:")?;
    let (meta, data) = rest.split_once(',')?;
    let mime = meta.strip_suffix(";base64")?;
    if !mime.starts_with("image/") || data.is_empty() {
        return None;
    }
    Some((mime, data))
}

fn user_message_updates(item: &Value, seen_user: bool) -> Vec<Value> {
    let parts = items(&item["content"]);
    let mut text = String::new();
    let mut image_chunks = Vec::new();
    for (idx, part) in parts.iter().enumerate() {
        if crate::protocol::is_image_anchor_block_at(parts, idx) {
            continue;
        }
        match string(&part["type"]) {
            "text" => text.push_str(string(&part["text"])),
            "image" => {
                if !seen_user {
                    if let Some((mime, data)) = parse_image_data_url(string(&part["url"])) {
                        image_chunks.push(json!({
                            "sessionUpdate": "user_message_chunk",
                            "content": { "type": "image", "mimeType": mime, "data": data },
                        }));
                        continue;
                    }
                }
                text.push_str("[图片]");
            }
            "localImage" => text.push_str("[图片]"),
            _ => {}
        }
    }
    let reply = question_reply(&text);
    if seen_user || reply.is_some() {
        let display = reply.unwrap_or(text);
        vec![json!({
            "sessionUpdate":"user_message_chunk",
            "content":{"type":"text","text":display},
            "inlineReply":seen_user,
        })]
    } else {
        let mut updates = Vec::new();
        if !text.is_empty() {
            updates.push(json!({"sessionUpdate":"user_message_chunk","content":{"type":"text","text":text}}));
        }
        updates.extend(image_chunks);
        updates
    }
}

fn emit_user_message(shared: &Shared, item: &Value, seen_user: bool) {
    for value in user_message_updates(item, seen_user) {
        update(shared, value);
    }
}

fn item_to_updates(
    item: &Value,
    done: bool,
    streamed: bool,
    self_thread_id: Option<&str>,
    parent_thread_id: Option<&str>,
    self_path: Option<&str>,
    out: &mut Vec<Value>,
) {
    let kind = string(&item["type"]);
    match kind {
        "userMessage" => {
            if done {
                out.extend(user_message_updates(item, false));
            }
            return;
        }
        "agentMessage" | "plan" => {
            if done {
                let item_id = string(&item["id"]);
                if !streamed {
                    let text = string(&item["text"]);
                    if !text.is_empty() {
                        out.push(json!({
                            "sessionUpdate": "agent_message_chunk",
                            "itemId": item["id"],
                            "done": true,
                            "content": {"type": "text", "text": text}
                        }));
                    }
                } else {
                    out.push(json!({
                        "sessionUpdate": "agent_message_done",
                        "itemId": (!item_id.is_empty()).then_some(item_id),
                    }));
                }
            }
            return;
        }
        "reasoning" => {
            if done {
                if !streamed {
                    let summaries: Vec<&str> = items(&item["summary"])
                        .iter()
                        .map(string)
                        .filter(|text| !text.is_empty())
                        .collect();
                    let last_idx = summaries.len().saturating_sub(1);
                    for (idx, text) in summaries.into_iter().enumerate() {
                        let mut ev = json!({
                            "sessionUpdate": "agent_thought_chunk",
                            "content": {"type": "text", "text": text}
                        });
                        if idx == last_idx {
                            ev["done"] = json!(true);
                        }
                        out.push(ev);
                    }
                } else {
                    out.push(json!({"sessionUpdate": "agent_thought_done"}));
                }
            }
            return;
        }
        "subAgentActivity" => {
            if !done {
                return;
            }
            let agent_thread_id = string(&item["agentThreadId"]);
            if agent_thread_id.is_empty() || self_thread_id == Some(agent_thread_id) {
                return;
            }
            let agent_path = string(&item["agentPath"]);
            let activity_kind = string(&item["kind"]);
            let to_parent = parent_thread_id == Some(agent_thread_id)
                || (parent_thread_id.is_some() && agent_path == "/root");
            // Messages can address any agent. A descendant path starts with our path and a separator.
            let to_peer = activity_kind == "interacted"
                && !agent_path.is_empty()
                && self_path.is_some_and(|own| {
                    !agent_path
                        .strip_prefix(own.trim_end_matches('/'))
                        .is_some_and(|rest| rest.starts_with('/'))
                });
            if to_parent || to_peer {
                let title = if to_parent {
                    "向主智能体发送消息".to_owned()
                } else {
                    format!("向 {} 发送消息", path_leaf(agent_path).unwrap_or(agent_path))
                };
                out.push(json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": item["id"],
                    "name": "send_message",
                    "kind": "other",
                    "status": "completed",
                    "title": title,
                    "rawInput": {"agentPath": agent_path},
                }));
                return;
            }
            let (action, status) = match activity_kind {
                "started" => ("started", "running"),
                "interacted" => ("interacted", "running"),
                "interrupted" => ("interrupted", "interrupted"),
                "completed" => ("completed", "completed"),
                _ => ("status", "completed"),
            };
            let timestamp_ms = item["completedAtMs"]
                .as_u64()
                .or_else(|| item["startedAtMs"].as_u64());
            out.push(json!({
                "sessionUpdate": "subagent_update",
                "eventId": item["id"],
                "subagentId": agent_thread_id,
                "sessionId": agent_thread_id,
                "action": action,
                "status": status,
                "name": path_leaf(agent_path).unwrap_or("子智能体"),
                "path": (!agent_path.is_empty()).then_some(agent_path),
                "model": item["model"].as_str().filter(|s| !s.is_empty()),
                "effort": item["reasoningEffort"].as_str().filter(|s| !s.is_empty()),
                "timestampMs": timestamp_ms,
                "inspectable": true,
            }));
            return;
        }
        "collabAgentToolCall" => {
            let receivers = items(&item["receiverThreadIds"]);
            if !receivers.is_empty() {
                let tool_name = string(&item["tool"]);
                let action = match tool_name {
                    "spawnAgent" => "started",
                    "sendInput" | "sendMessage" | "followupTask" | "resumeAgent" => "interacted",
                    "interruptAgent" => "interrupted",
                    "closeAgent" => "completed",
                    _ => "status",
                };
                let item_id = string(&item["id"]);
                let item_failed = matches!(string(&item["status"]), "failed" | "declined");
                let timestamp_ms = item["completedAtMs"]
                    .as_u64()
                    .or_else(|| item["startedAtMs"].as_u64());
                for receiver in receivers {
                    let tid = string(receiver);
                    if tid.is_empty() || self_thread_id == Some(tid) {
                        continue;
                    }
                    let state_obj = &item["agentsStates"][tid];
                    let state_status = state_obj["status"].as_str().map(map_collab_status);
                    let status = state_status.unwrap_or_else(|| {
                        if item_failed {
                            "failed"
                        } else if !done {
                            "running"
                        } else if action == "interrupted" {
                            "interrupted"
                        } else {
                            "completed"
                        }
                    });
                    out.push(json!({
                        "sessionUpdate": "subagent_update",
                        "eventId": format!("{item_id}:{tid}"),
                        "subagentId": tid,
                        "sessionId": tid,
                        "action": action,
                        "status": status,
                        "model": item["model"].as_str().filter(|s| !s.is_empty()),
                        "effort": item["reasoningEffort"].as_str().filter(|s| !s.is_empty()),
                        "prompt": item["prompt"].as_str().filter(|s| !s.is_empty()),
                        "detail": state_obj["message"].as_str().filter(|s| !s.is_empty()),
                        "timestampMs": timestamp_ms,
                        "inspectable": true,
                    }));
                }
                return;
            }
        }
        _ => (),
    }
    let status = if !done {
        "in_progress"
    } else if matches!(string(&item["status"]), "failed" | "declined")
        || item["success"] == false
        || item["exitCode"].as_i64().is_some_and(|c| c != 0)
    {
        "failed"
    } else {
        "completed"
    };
    let mut call = match kind {
        "commandExecution" => {
            json!({"kind":"execute","rawInput":{"command":item["command"]},"rawOutput":item["aggregatedOutput"]})
        }
        "fileChange" => {
            let diff = items(&item["changes"])
                .iter()
                .map(|c| format!("{}\n{}", string(&c["path"]), string(&c["diff"])))
                .collect::<Vec<_>>()
                .join("\n");
            json!({"kind":"edit","rawInput":{"path":item["changes"][0]["path"],"fileChanges":item["changes"]},"rawOutput":diff})
        }
        "webSearch" => json!({"kind":"search","rawInput":{"query":item["query"]}}),
        "imageView" => json!({"kind":"read","rawInput":{"path":item["path"]}}),
        "mcpToolCall" | "dynamicToolCall" | "collabAgentToolCall" => {
            json!({"name":item["tool"],"rawInput":item["arguments"],
            "rawOutput":item["error"]["message"].as_str().map(str::to_owned).or_else(||item.get("result").filter(|r|!r.is_null()).map(Value::to_string))})
        }
        _ => return,
    };
    call["toolCallId"] = item["id"].clone();
    call["sessionUpdate"] = json!(if done {
        "tool_call_update"
    } else {
        "tool_call"
    });
    call["status"] = json!(status);
    out.push(call);
}

fn emit_item(shared: &Shared, item: &Value, done: bool, streamed: bool) {
    let self_thread_id = shared.session_id.lock().unwrap().clone();
    if let Some(state) = shared.codex.as_ref() {
        match string(&item["type"]) {
            "subAgentActivity" => {
                if let Some(tid) = item["agentThreadId"].as_str().filter(|s| !s.is_empty()) {
                    if self_thread_id.as_deref() != Some(tid) {
                        state.subagents.lock().unwrap().insert(tid.to_owned());
                    }
                }
            }
            "collabAgentToolCall" => {
                let mut tracked = state.subagents.lock().unwrap();
                for receiver in items(&item["receiverThreadIds"]) {
                    if let Some(tid) = receiver.as_str().filter(|s| !s.is_empty()) {
                        if self_thread_id.as_deref() != Some(tid) {
                            tracked.insert(tid.to_owned());
                        }
                    }
                }
            }
            _ => {}
        }
    }
    let mut updates = Vec::new();
    item_to_updates(
        item,
        done,
        streamed,
        self_thread_id.as_deref(),
        None,
        None,
        &mut updates,
    );
    for value in updates {
        update(shared, value);
    }
}

fn question_options(value: &Value, strings: bool) -> Option<Vec<Value>> {
    if value.is_null() {
        return Some(vec![]);
    }
    value
        .as_array()?
        .iter()
        .map(|option| {
            if strings {
                let label = option.as_str().filter(|label| !label.trim().is_empty())?;
                Some(json!({"label":label}))
            } else {
                let label = option["label"]
                    .as_str()
                    .filter(|label| !label.trim().is_empty())?;
                Some(json!({"label":label,"description":string(&option["description"])}))
            }
        })
        .collect()
}

fn rpc_questions(value: &Value) -> Option<Vec<Value>> {
    let raw = value.as_array().filter(|questions| !questions.is_empty())?;
    let mut ids = HashSet::new();
    raw.iter()
        .map(|question| {
            let id = question["id"].as_str().filter(|id| !id.is_empty())?;
            if !ids.insert(id.to_owned()) {
                return None;
            }
            let text = question["question"]
                .as_str()
                .filter(|question| !question.trim().is_empty())?;
            Some(json!({
                "id":id,
                "header":string(&question["header"]),
                "question":text,
                "isOther":question["isOther"].as_bool().unwrap_or(false),
                "isSecret":question["isSecret"].as_bool().unwrap_or(false),
                "options":question_options(&question["options"], false)?,
            }))
        })
        .collect()
}

fn async_questions(item: &Value) -> Option<Vec<Value>> {
    if item["type"] != "agentMessage" || item["delivery"] != "async" {
        return None;
    }
    let item_id = item["id"].as_str().filter(|id| !id.is_empty())?;
    let raw = item["questions"]
        .as_array()
        .filter(|questions| !questions.is_empty())?;
    raw.iter()
        .enumerate()
        .map(|(index, question)| {
            let title = question["title"]
                .as_str()
                .filter(|title| !title.trim().is_empty())?;
            Some(json!({
                "id":json!(["request_user_input_async", item_id, index]).to_string(),
                "question":title,
                "isOther":true,
                "isSecret":false,
                "options":question_options(&question["options"], true)?,
            }))
        })
        .collect()
}

fn question_display(questions: &[Value], answers: &HashMap<String, String>) -> String {
    questions
        .iter()
        .map(|question| {
            let id = string(&question["id"]);
            let answer = if question["isSecret"] == true {
                "已隐藏"
            } else {
                answers.get(id).map(String::as_str).unwrap_or_default()
            };
            format!("问：{}\n答：{}", string(&question["question"]), answer)
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn validate_answers(
    questions: &[Value],
    answers: &HashMap<String, String>,
) -> Result<(), SessionError> {
    if answers.len() != questions.len()
        || questions.iter().any(|question| {
            answers
                .get(string(&question["id"]))
                .map_or(true, |answer| answer.trim().is_empty())
        })
    {
        return Err(SessionError::Refused("问题答案不完整或包含未知问题".into()));
    }
    Ok(())
}

pub(super) async fn respond(
    shared: &Shared,
    request: &Value,
    option: Option<&str>,
) -> Result<(), SessionError> {
    let allow = option == Some("accept");
    let result = if let Some(permissions) = request.get("permissions") {
        json!({"permissions":if allow{permissions.clone()}else{json!({})},"scope":"turn"})
    } else {
        json!({"decision":if allow{"accept"}else{"decline"}})
    };
    shared
        .write(&json!({"id":request["id"],"result":result}))
        .await
}

pub(super) async fn answer(
    shared: Arc<Shared>,
    request_id: &str,
    answers: Option<HashMap<String, String>>,
    follow_up: bool,
) -> Result<(), SessionError> {
    let state = shared.codex.as_ref().ok_or(SessionError::NotRunning)?;
    let request = state
        .questions
        .lock()
        .unwrap()
        .remove(request_id)
        .ok_or_else(|| SessionError::UnknownRequest(request_id.to_string()))?;
    let restore = |state: &State, request: PendingQuestion| {
        let turn = state.turn.lock().unwrap();
        let restorable = if request.rpc_id.is_some() {
            shared.in_flight.load(Ordering::SeqCst)
                && !turn.cancelled
                && !turn.failed
                && turn.id.as_deref().map_or(true, |id| id == request.turn_id)
        } else {
            !turn.cancelled && !turn.failed
        };
        if restorable {
            state
                .questions
                .lock()
                .unwrap()
                .insert(request_id.to_string(), request);
        }
    };
    let Some(answers) = answers else {
        if let Some(rpc_id) = &request.rpc_id {
            if let Err(error) = shared
                .write(&json!({"id":rpc_id,"result":{"answers":{}}}))
                .await
            {
                restore(state, request);
                return Err(error);
            }
        }
        update(
            &shared,
            json!({"sessionUpdate":"codex_question_resolved","requestId":request_id,"text":null,"followUp":false}),
        );
        return Ok(());
    };
    if let Err(error) = validate_answers(&request.questions, &answers) {
        restore(state, request);
        return Err(error);
    }
    let display = question_display(&request.questions, &answers);
    if let Some(rpc_id) = &request.rpc_id {
        let mut by_id = serde_json::Map::new();
        for question in &request.questions {
            let id = string(&question["id"]);
            by_id.insert(
                id.to_string(),
                json!({"answers":[answers.get(id).cloned().unwrap_or_default()]}),
            );
        }
        let response = json!({"id":rpc_id,"result":{"answers":Value::Object(by_id)}});
        if let Err(error) = shared.write(&response).await {
            restore(state, request);
            return Err(error);
        }
        update(
            &shared,
            json!({"sessionUpdate":"codex_question_resolved","requestId":request_id,"text":display,"followUp":false}),
        );
        return Ok(());
    }

    let rows: Vec<_> = request
        .questions
        .iter()
        .map(|question| {
            let id = string(&question["id"]);
            json!({"questionItemId":question["id"],"question":question["question"],"answer":answers.get(id).cloned().unwrap_or_default()})
        })
        .collect();
    let text = format!(
        "<send_user_message_question_reply>\n{}\n</send_user_message_question_reply>",
        json!(rows)
    );
    let active = shared.in_flight.load(Ordering::SeqCst) && {
        let turn = state.turn.lock().unwrap();
        turn.epoch == request.turn_epoch
            && !turn.cancelled
            && turn.id.as_deref().map_or(true, |id| id == request.turn_id)
    };
    if active {
        let session_id = shared.session_id()?;
        let result = shared
            .request(
                "turn/steer",
                json!({"threadId":session_id,"expectedTurnId":request.turn_id,"input":[{"type":"text","text":text}]}),
            )
            .await;
        return match result {
            Ok(_) => {
                update(
                    &shared,
                    json!({"sessionUpdate":"codex_question_resolved","requestId":request_id,"text":display,"followUp":false}),
                );
                Ok(())
            }
            Err(error) => {
                restore(state, request);
                Err(io(error.message))
            }
        };
    }
    if shared.in_flight.load(Ordering::SeqCst) {
        restore(state, request);
        return Err(SessionError::Refused(
            "上一轮的问题，请等当前任务结束后再提交".into(),
        ));
    }
    if !follow_up {
        restore(state, request);
        return Err(SessionError::Refused(
            "当前没有进行中的 Codex 回合，不能原地提交答案".into(),
        ));
    }
    if {
        let turn = state.turn.lock().unwrap();
        turn.cancelled || turn.failed
    } {
        return Err(SessionError::Refused("该 Codex 问题已取消".into()));
    }
    let session_id = shared.session_id()?;
    if shared
        .in_flight
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        restore(state, request);
        return Err(SessionError::Refused(
            "上一轮还在进行，请等待结束或先停止".into(),
        ));
    }
    match prompt(shared.clone(), session_id, &text, &[]).await {
        Ok(()) => {
            update(
                &shared,
                json!({"sessionUpdate":"codex_question_resolved","requestId":request_id,"text":display,"followUp":true}),
            );
            Ok(())
        }
        Err(error) => {
            restore(state, request);
            Err(io(error.to_string()))
        }
    }
}

impl State {
    fn open_question(
        &self,
        shared: &Shared,
        rpc_id: Option<Value>,
        turn_id: String,
        turn_epoch: u64,
        questions: Vec<Value>,
        blocking: bool,
    ) {
        let key = format!("codex-q-{}", NEXT_QUESTION.fetch_add(1, Ordering::SeqCst));
        let async_message = rpc_id.is_none();
        self.questions.lock().unwrap().insert(
            key.clone(),
            PendingQuestion {
                rpc_id,
                turn_id,
                turn_epoch,
                questions: questions.clone(),
            },
        );
        update(
            shared,
            json!({"sessionUpdate":"codex_question","requestId":key,"blocking":blocking,"asyncMessage":async_message,"questions":questions}),
        );
    }

    fn clear_questions(&self, shared: &Shared, keep_async: bool) {
        let removed: Vec<String> = {
            let mut removed = vec![];
            self.questions.lock().unwrap().retain(|key, question| {
                let remove = !keep_async || question.rpc_id.is_some();
                if remove {
                    removed.push(key.clone());
                }
                !remove
            });
            removed
        };
        for request_id in removed {
            shared.emit(SessionEvent::PermissionCancelled { request_id });
        }
    }

    async fn receive_question_request(
        &self,
        shared: &Shared,
        id: &Value,
        params: &Value,
        own: bool,
    ) {
        let Some(questions) = rpc_questions(&params["questions"]) else {
            let error = json!({"code":-32602,"message":"Invalid requestUserInput questions"});
            let _ = shared.write(&json!({"id":id,"error":error})).await;
            return;
        };
        let turn_id = params["turnId"]
            .as_str()
            .or_else(|| params["turn"]["id"].as_str())
            .filter(|id| !id.is_empty())
            .map(str::to_owned);
        if let Some(turn_id) = turn_id {
            let turn = self.turn.lock().unwrap();
            if own
                && shared.in_flight.load(Ordering::SeqCst)
                && !turn.cancelled
                && turn.id.as_deref().map_or(true, |active| active == turn_id)
            {
                self.open_question(
                    shared,
                    Some(id.clone()),
                    turn_id,
                    turn.epoch,
                    questions,
                    params["isBlocking"].as_bool().unwrap_or(true),
                );
                return;
            }
        }
        let _ = shared
            .write(&json!({"id":id,"result":{"answers":{}}}))
            .await;
    }

    pub(super) async fn cancel(
        &self,
        shared: &Shared,
        session_id: String,
    ) -> Result<(), SessionError> {
        let (turn_id, questions) = {
            let mut turn = self.turn.lock().unwrap();
            turn.cancelled = true;
            let questions: Vec<_> = self.questions.lock().unwrap().drain().collect();
            (turn.id.clone(), questions)
        };
        for (request_id, question) in questions {
            if let Some(rpc_id) = question.rpc_id {
                let _ = shared
                    .write(&json!({"id":rpc_id,"result":{"answers":{}}}))
                    .await;
            }
            shared.emit(SessionEvent::PermissionCancelled { request_id });
        }
        let pending: Vec<_> = shared.permissions.lock().unwrap().drain().collect();
        for (request_id, r) in pending {
            respond(shared, &r, None).await?;
            shared.emit(SessionEvent::PermissionCancelled { request_id });
        }
        if let Some(id) = turn_id {
            shared
                .request("turn/interrupt", json!({"threadId":session_id,"turnId":id}))
                .await
                .map_err(|e| io(e.message))?;
        }
        Ok(())
    }

    pub(super) async fn receive(&self, shared: &Arc<Shared>, method: &str, msg: &Value) {
        if method == "skills/changed" && msg.get("id").is_none() && shared.router.is_none() && shared.session_id().is_ok() {
            let shared = shared.clone();
            tokio::spawn(async move { advertise_skills(&shared).await; });
            return;
        }
        let p = &msg["params"];
        if method == "thread/started"
            && msg.get("id").is_none()
            && self
                .commit
                .handles_thread(thread_subagent_meta(&p["thread"]).0.as_deref())
        {
            return;
        }
        if self.commit.handles_thread(p["threadId"].as_str()) {
            if let Some(id) = msg.get("id") {
                commit::deny_live_request(shared, method, id).await;
            } else {
                self.commit.receive(method, p);
            }
            return;
        }
        let thread = shared.session_id.lock().unwrap().clone();
        let own = thread.as_deref().is_some_and(|id| p["threadId"] == id);
        if let Some(id) = msg.get("id") {
            if method == "item/tool/call" && shared.router.is_some() {
                let valid = {
                    let mut turn = self.turn.lock().unwrap();
                    own && shared.in_flight.load(Ordering::SeqCst) && !turn.cancelled
                        && p["namespace"].is_null() && p["turnId"].as_str().is_some_and(|id| {
                            turn.id.as_deref().map_or(true, |current| id == current)
                        })
                        && p["callId"].as_str().is_some_and(|call| !call.is_empty() && turn.dynamic_calls.insert(call.to_owned()))
                };
                let token = shared.router.as_ref().and_then(|router| router.turn_token());
                let shared = shared.clone();
                let id = id.clone();
                let name = string(&p["tool"]).to_owned();
                let arguments = p["arguments"].clone();
                tokio::spawn(async move {
                    let reply = if valid {
                        shared.router.as_ref().unwrap().call(token, name, arguments).await
                    } else {
                        router::Reply::error("Invalid or repeated Router tool request")
                    };
                    let result = json!({"success":!reply.is_error,"contentItems":[{"type":"inputText","text":reply.result.to_string()}]});
                    let _ = shared.write(&json!({"id":id,"result":result})).await;
                });
            } else if shared.router.is_some() && matches!(method,
                "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" | "item/permissions/requestApproval") {
                let mut request = json!({"id":id});
                if method == "item/permissions/requestApproval" { request["permissions"] = p["permissions"].clone(); }
                let _ = respond(shared, &request, None).await;
            } else if method == "item/tool/requestUserInput" {
                self.receive_question_request(shared, id, p, own).await;
            } else if own
                && matches!(
                    method,
                    "item/commandExecution/requestApproval"
                        | "item/fileChange/requestApproval"
                        | "item/permissions/requestApproval"
                )
            {
                let mut request = json!({"id":id});
                let reason = string(&p["reason"]);
                let mut call = match method {
                    "item/commandExecution/requestApproval" => {
                        json!({"kind":"execute","title":reason,"rawInput":{"command":p["command"].as_str().unwrap_or(reason)}})
                    }
                    "item/fileChange/requestApproval" => {
                        json!({"name":"文件修改","title":format!("{} {}",reason,string(&p["grantRoot"]))})
                    }
                    _ => {
                        request["permissions"] = p["permissions"].clone();
                        json!({"name":"扩展权限","title":format!("{} {}",reason,p["permissions"])})
                    }
                };
                call["toolCallId"] = p["itemId"].clone();
                call["status"] = json!("pending");
                let request_id = format!(
                    "codex-{}",
                    shared.next_permission.fetch_add(1, Ordering::SeqCst)
                );
                shared
                    .permissions
                    .lock()
                    .unwrap()
                    .insert(request_id.clone(), request);
                shared.emit(SessionEvent::AcpPermission {
                    request_id,
                    tool_call: call,
                    options: json!([
                    {"optionId":"accept","kind":"allow_once","name":"允许"},
                    {"optionId":"decline","kind":"reject_once","name":"拒绝"}]),
                });
            } else {
                let error = json!({"code":-32601,"message":"Unsupported client request"});
                let _ = shared.write(&json!({"id":id,"error":error})).await;
            }
            return;
        }
        if method == "thread/started" {
            let t = &p["thread"];
            if !t["source"]["subAgent"]["other"].is_string() {
                let (parent_id, path, role, name) = thread_subagent_meta(t);
                let known_parent = parent_id.as_deref().is_some_and(|pid| {
                    thread.as_deref() == Some(pid) || self.subagents.lock().unwrap().contains(pid)
                });
                if known_parent {
                    if let Some(child_id) = t["id"].as_str().filter(|s| !s.is_empty()) {
                        self.subagents.lock().unwrap().insert(child_id.to_owned());
                        let parent_subagent_id =
                            parent_id.filter(|pid| thread.as_deref() != Some(pid.as_str()));
                        update(
                            shared,
                            json!({
                                "sessionUpdate": "subagent_update",
                                "subagentId": child_id,
                                "sessionId": child_id,
                                "parentSubagentId": parent_subagent_id,
                                "action": "metadata",
                                "status": map_thread_status(&t["status"]),
                                "name": name,
                                "path": path,
                                "role": role,
                                "model": t["model"].as_str().filter(|s| !s.is_empty()),
                                "effort": t["reasoningEffort"].as_str().filter(|s| !s.is_empty()),
                                "timestampMs": sec_to_ms(&t["createdAt"]),
                                "inspectable": true,
                            }),
                        );
                    }
                }
            }
            return;
        }
        if method == "thread/status/changed" {
            if let Some(tid) = p["threadId"].as_str().filter(|s| !s.is_empty()) {
                if !own && self.subagents.lock().unwrap().contains(tid) {
                    update(
                        shared,
                        json!({
                            "sessionUpdate": "subagent_update",
                            "subagentId": tid,
                            "sessionId": tid,
                            "action": "status",
                            "status": map_thread_status(&p["status"]),
                            "inspectable": true,
                        }),
                    );
                    return;
                }
            }
        }
        if !own {
            self.title.receive(method, p);
            return;
        }
        if method == "thread/name/updated" {
            self.title.cancel();
            if let Some(name) = p["threadName"].as_str().filter(|name| !name.trim().is_empty()) {
                update(shared, json!({"sessionUpdate":"session_info_update","title":name,"sessionId":p["threadId"]}));
            }
            return;
        }
        if method == "serverRequest/resolved" {
            shared.permissions.lock().unwrap().retain(|key, r| {
                if r["id"] != p["requestId"] {
                    return true;
                }
                shared.emit(SessionEvent::PermissionCancelled {
                    request_id: key.clone(),
                });
                false
            });
            let resolved = {
                let mut questions = self.questions.lock().unwrap();
                let key = questions.iter().find_map(|(key, question)| {
                    (question.rpc_id.as_ref() == Some(&p["requestId"])).then(|| key.clone())
                });
                key.and_then(|key| questions.remove(&key).map(|_| key))
            };
            if let Some(request_id) = resolved {
                shared.emit(SessionEvent::PermissionCancelled { request_id });
            }
            return;
        }
        if !shared.in_flight.load(Ordering::SeqCst) {
            return;
        }
        let mut turn = self.turn.lock().unwrap();
        if let Some(id) = &turn.id {
            if p["turnId"]
                .as_str()
                .or(p["turn"]["id"].as_str())
                .is_some_and(|other| other != id)
            {
                return;
            }
        }
        match method {
            "error" if p["willRetry"] == true && !turn.cancelled => {
                update(shared, retry_update(&p["error"]));
            }
            "turn/started" if turn.compacting => {
                turn.id = p["turn"]["id"].as_str().map(str::to_owned);
                if turn.cancelled {
                    let pending = shared.clone();
                    let id = turn.id.clone();
                    let thread = p["threadId"].clone();
                    tokio::spawn(async move {
                        let _ = pending.request("turn/interrupt", json!({"threadId":thread,"turnId":id})).await;
                    });
                }
            }
            "turn/plan/updated" => {
                if let Some(plan) = turn_plan_update(p) {
                    update(shared, plan);
                }
            }
            "item/agentMessage/delta" | "item/plan/delta" | "item/reasoning/summaryTextDelta" => {
                let text = string(&p["delta"]);
                if !text.is_empty() {
                    if shared.router.is_none() {
                        turn.tps.on_output_delta(std::time::Instant::now());
                    }
                    turn.streamed.insert(string(&p["itemId"]).to_owned());
                    if method.contains("reasoning") {
                        chunk(shared, "agent_thought_chunk", text);
                    } else {
                        update(
                            shared,
                            json!({"sessionUpdate":"agent_message_chunk","itemId":p["itemId"],
                                "content":{"type":"text","text":text}}),
                        );
                    }
                }
            }
            "item/started" | "item/completed" => {
                let item = &p["item"];
                if shared.router.is_none() {
                    turn.tps.on_item(
                        string(&item["type"]),
                        method == "item/completed",
                        std::time::Instant::now(),
                    );
                }
                let streamed = turn.streamed.remove(string(&item["id"]));
                let async_question = if method == "item/completed" && !turn.cancelled {
                    if let (Some(questions), Some(turn_id)) =
                        (async_questions(item), p["turnId"].as_str())
                    {
                        if !turn.question_items.insert(string(&item["id"]).to_string()) {
                            return;
                        }
                        Some((turn_id.to_owned(), questions))
                    } else {
                        None
                    }
                } else {
                    None
                };
                if item["type"] == "userMessage" && method == "item/completed" && !turn.cancelled {
                    self.title.start(shared, item);
                } else if item["type"] != "userMessage" {
                    emit_item(shared, item, method == "item/completed", streamed);
                }
                if let Some((turn_id, questions)) = async_question {
                    self.open_question(shared, None, turn_id, turn.epoch, questions, false);
                }
            }
            "thread/tokenUsage/updated" => {
                let u = &p["tokenUsage"];
                let last = &u["last"];
                update(
                    shared,
                    json!({"sessionUpdate":"usage_update","used":last["totalTokens"],"size":u["modelContextWindow"]}),
                );
                let total_tokens = u["total"]["totalTokens"].as_u64();
                if total_tokens.is_none() || turn.last_total_tokens != total_tokens {
                    let step_output = last["outputTokens"].as_u64().unwrap_or(0);
                    if shared.router.is_none() {
                        if let Some(sample) = turn.tps.on_token_usage(step_output, std::time::Instant::now()) {
                            shared.emit(SessionEvent::TokenSpeed {
                                output_tokens: sample.output_tokens,
                                duration_ms: sample.duration_ms,
                            });
                        }
                    }
                    turn.turn_input = turn.turn_input.saturating_add(last["inputTokens"].as_u64().unwrap_or(0));
                    turn.turn_cache_read = turn.turn_cache_read.saturating_add(last["cachedInputTokens"].as_u64().unwrap_or(0));
                    turn.turn_cache_write = turn.turn_cache_write.saturating_add(last["cacheWriteInputTokens"].as_u64().unwrap_or(0));
                    turn.turn_output = turn.turn_output.saturating_add(step_output);
                    turn.turn_requests = turn.turn_requests.saturating_add(1);
                    turn.last_total_tokens = total_tokens;
                    turn.usage = Some(json!({
                        "inputTokens": turn.turn_input,
                        "cachedReadTokens": turn.turn_cache_read,
                        "cacheWriteTokens": turn.turn_cache_write,
                        "outputTokens": turn.turn_output,
                        "requests": turn.turn_requests
                    }));
                }
            }
            "turn/completed" => {
                turn.tps.reset();
                if let Some(router) = &shared.router { router.end_turn(); }
                shared.in_flight.store(false, Ordering::SeqCst);
                shared.permissions.lock().unwrap().clear();
                let result = &p["turn"];
                if !turn.compacting {
                    self.mark_turn(shared, string(&result["id"]));
                } else if result["status"] == "completed" {
                    update(shared, json!({"sessionUpdate":"context_compacted"}));
                }
                let keep_async = !matches!(string(&result["status"]), "failed" | "interrupted");
                turn.failed = !keep_async;
                self.clear_questions(shared, keep_async);
                if result["status"] == "failed" {
                    shared.emit_error(
                        "prompt",
                        RpcError::io(
                            result["error"]["message"]
                                .as_str()
                                .unwrap_or("Codex 执行失败"),
                        ),
                    );
                } else {
                    shared.emit(SessionEvent::AcpTurnEnd {
                        stop_reason: if result["status"] == "interrupted" {
                            "cancelled"
                        } else {
                            "end_turn"
                        }
                        .into(),
                        usage: turn.usage.take(),
                    });
                }
            }
            _ => (),
        }
    }
}

#[cfg(test)]
#[test]
fn question_reply_requires_a_complete_message() {
    let wrap = |body: &str| {
        format!("<send_user_message_question_reply>{body}</send_user_message_question_reply>")
    };
    let valid = wrap(r#"[{"question":"方向？","answer":"继续"}]"#);
    assert_eq!(
        question_reply(&valid).as_deref(),
        Some("问：方向？\n答：继续")
    );
    for text in [
        format!("示例：{valid}"),
        format!("{valid} 后续"),
        wrap("[]"),
        wrap("not json"),
        wrap(r#"[{"question":"Q","answer":"A"},{"question":"Q2","answer":null}]"#),
        wrap(r#"[{"question":"Q","answer":" "}]"#),
    ] {
        assert_eq!(question_reply(&text), None);
    }
}

#[cfg(test)]
#[test]
fn maps_codex_turn_plan_snapshots() {
    let plan = turn_plan_update(&json!({"explanation":"Next", "plan":[
        {"step":"Check","status":"completed"},
        {"step":"Build","status":"inProgress"},
        {"step":"Test","status":"pending"}
    ]})).unwrap();
    assert_eq!(plan["sessionUpdate"], "plan");
    assert_eq!(plan["entries"][1], json!({"content":"Build","status":"in_progress"}));
    assert_eq!(plan["explanation"], "Next");
    assert!(turn_plan_update(&json!({"plan":[{}]})).is_none());
    assert_eq!(turn_plan_update(&json!({"plan":[]})).unwrap()["entries"], json!([]));
}

#[cfg(test)]
#[test]
fn maps_codex_subagent_activity_and_collab_calls() {
    let activity = json!({
        "type": "subAgentActivity",
        "id": "call_1",
        "kind": "started",
        "agentThreadId": "child-1",
        "agentPath": "/root/registry",
        "model": "gpt-6.2-sol",
        "reasoningEffort": "high",
        "startedAtMs": 1700000000000u64,
        "completedAtMs": 1700000000010u64,
    });
    let mut updates = Vec::new();
    item_to_updates(&activity, false, false, Some("root-1"), None, None, &mut updates);
    assert!(updates.is_empty());

    item_to_updates(&activity, true, false, Some("root-1"), None, None, &mut updates);
    assert_eq!(updates.len(), 1);
    assert_eq!(updates[0]["sessionUpdate"], "subagent_update");
    assert_eq!(updates[0]["subagentId"], "child-1");
    assert_eq!(updates[0]["name"], "registry");
    assert_eq!(updates[0]["action"], "started");
    assert_eq!(updates[0]["status"], "running");

    // Inside child view, messaging back to /root becomes a regular tool row rather than a nested subagent.
    let back_to_root = json!({
        "type": "subAgentActivity",
        "id": "call_2",
        "kind": "interacted",
        "agentThreadId": "root-1",
        "agentPath": "/root",
    });
    let mut child_updates = Vec::new();
    item_to_updates(
        &back_to_root, true, false, Some("child-1"), Some("root-1"),
        Some("/root/registry"), &mut child_updates,
    );
    assert_eq!(child_updates.len(), 1);
    assert_eq!(child_updates[0]["sessionUpdate"], "tool_call_update");
    assert_eq!(child_updates[0]["name"], "send_message");

    // collabAgentToolCall maps receiverThreadIds into subagent_update.
    let collab = json!({
        "type": "collabAgentToolCall",
        "id": "collab_1",
        "tool": "spawnAgent",
        "status": "completed",
        "senderThreadId": "root-1",
        "receiverThreadIds": ["child-2"],
        "prompt": "Build UI",
        "model": "gpt-6.2-sol",
        "reasoningEffort": "high",
        "agentsStates": { "child-2": { "status": "completed", "message": "Done" } },
    });
    let mut collab_updates = Vec::new();
    item_to_updates(&collab, true, false, Some("root-1"), None, None, &mut collab_updates);
    assert_eq!(collab_updates.len(), 1);
    assert_eq!(collab_updates[0]["sessionUpdate"], "subagent_update");
    assert_eq!(collab_updates[0]["subagentId"], "child-2");
    assert_eq!(collab_updates[0]["action"], "started");
    assert_eq!(collab_updates[0]["status"], "completed");
    assert_eq!(collab_updates[0]["detail"], "Done");
}

#[cfg(test)]
#[test]
fn replays_codex_peer_messages_as_tools_and_descendant_messages_as_activity() {
    let mut message = json!({
        "type": "subAgentActivity",
        "kind": "interacted",
        "id": "message-1",
        "agentThreadId": "target-1",
        "agentPath": "/root/worker-two",
    });
    let mut updates = Vec::new();
    item_to_updates(
        &message,
        true,
        false,
        Some("worker-1"),
        Some("root-1"),
        Some("/root/worker"),
        &mut updates,
    );
    assert_eq!(updates.len(), 1);
    assert_eq!(updates[0]["sessionUpdate"], "tool_call_update");
    assert_eq!(updates[0]["toolCallId"], "message-1");
    assert_eq!(updates[0]["name"], "send_message");
    assert_eq!(updates[0]["title"], "向 worker-two 发送消息");

    updates.clear();
    message["agentPath"] = json!("/root/worker/helper");
    item_to_updates(
        &message,
        true,
        false,
        Some("worker-1"),
        Some("root-1"),
        Some("/root/worker"),
        &mut updates,
    );
    assert_eq!(updates.len(), 1);
    assert_eq!(updates[0]["sessionUpdate"], "subagent_update");
    assert_eq!(updates[0]["action"], "interacted");
}

#[cfg(test)]
#[test]
fn tracks_subagent_turn_timing_across_in_progress_and_multi_turn() {
    let thread = json!({ "createdAt": 1_700_000_100 });

    // Single running turn without startedAt falls back to thread.createdAt.
    let mut first = SubagentTurnTiming::default();
    first.record(&json!({ "id": "t1", "status": "inProgress", "items": [] }));
    assert_eq!(first.finish(&thread, "running"), (None, Some(1_700_000_100_000)));

    // Single running turn with item startedAtMs uses item timestamp over thread.createdAt.
    let mut item_ts = SubagentTurnTiming::default();
    item_ts.record(&json!({
        "id": "t1",
        "status": "inProgress",
        "items": [{ "startedAtMs": 1_700_000_105_500u64 }]
    }));
    assert_eq!(
        item_ts.finish(&thread, "running"),
        (None, Some(1_700_000_105_500))
    );

    // Multi-turn: completed first turn + in-progress second turn keeps both separate.
    let mut multi = SubagentTurnTiming::default();
    multi.record(&json!({ "id": "t1", "status": "completed", "durationMs": 20_000 }));
    multi.record(&json!({ "id": "t2", "status": "inProgress", "startedAt": 1_700_000_300 }));
    assert_eq!(
        multi.finish(&thread, "running"),
        (Some(20_000), Some(1_700_000_300_000))
    );

    // Finished thread clears active_started_at_ms and sums completed turns.
    let mut done = SubagentTurnTiming::default();
    done.record(&json!({ "id": "t1", "status": "completed", "durationMs": 20_000 }));
    done.record(&json!({
        "id": "t2",
        "status": "completed",
        "startedAt": 1_700_000_300,
        "completedAt": 1_700_000_315
    }));
    assert_eq!(done.finish(&thread, "completed"), (Some(35_000), None));
}

#[cfg(test)]
#[test]
fn emits_done_markers_for_completed_agent_messages_and_reasoning() {
    let msg = json!({ "type": "agentMessage", "id": "msg-1", "text": "Hello" });
    let mut updates = Vec::new();
    item_to_updates(&msg, false, true, Some("root-1"), None, None, &mut updates);
    assert!(updates.is_empty());

    // Streamed message completion emits agent_message_done without duplicating text.
    item_to_updates(&msg, true, true, Some("root-1"), None, None, &mut updates);
    assert_eq!(updates.len(), 1);
    assert_eq!(updates[0]["sessionUpdate"], "agent_message_done");
    assert_eq!(updates[0]["itemId"], "msg-1");

    // Non-streamed/replayed message emits a single text chunk marked done.
    updates.clear();
    item_to_updates(&msg, true, false, Some("root-1"), None, None, &mut updates);
    assert_eq!(updates.len(), 1);
    assert_eq!(updates[0]["sessionUpdate"], "agent_message_chunk");
    assert_eq!(updates[0]["itemId"], "msg-1");
    assert_eq!(updates[0]["done"], true);
    assert_eq!(updates[0]["content"]["text"], "Hello");

    // Streamed reasoning completion emits agent_thought_done.
    let reasoning = json!({ "type": "reasoning", "id": "r-1", "summary": ["Part 1", "Part 2"] });
    updates.clear();
    item_to_updates(&reasoning, true, true, Some("root-1"), None, None, &mut updates);
    assert_eq!(updates.len(), 1);
    assert_eq!(updates[0]["sessionUpdate"], "agent_thought_done");

    // Non-streamed reasoning emits all summary chunks and marks the last one done.
    updates.clear();
    item_to_updates(&reasoning, true, false, Some("root-1"), None, None, &mut updates);
    assert_eq!(updates.len(), 2);
    assert_eq!(updates[0]["sessionUpdate"], "agent_thought_chunk");
    assert!(updates[0].get("done").is_none());
    assert_eq!(updates[1]["sessionUpdate"], "agent_thought_chunk");
    assert_eq!(updates[1]["done"], true);
}

#[cfg(test)]
#[test]
fn formats_codex_quota_windows_cleanly_including_non_standard_durations_and_expired_plus() {
    let payload = json!({
        "accountId": "acct-example-1",
        "rateLimitsByLimitId": {
            "codex": {
                "limitId": "codex",
                "limitName": null,
                "planType": "free",
                "primary": { "usedPercent": 100, "windowDurationMins": 2400, "resetsAt": 1800000000 },
                "secondary": { "usedPercent": 25, "windowDurationMins": 10080, "resetsAt": 0 }
            }
        }
    });
    let (usage, account_hash) = parse_usage_with_account(&payload).unwrap();
    assert!(account_hash.is_some());
    assert_ne!(account_hash.as_deref(), Some("acct-example-1"));
    assert_eq!(usage.groups.len(), 1);
    assert_eq!(usage.groups[0].name, "Codex");
    let buckets = &usage.groups[0].buckets;
    assert_eq!(buckets.len(), 2);
    assert_eq!(buckets[0].name, "1 天 16 小时额度");
    assert_eq!(buckets[0].window.as_deref(), Some("mins:2400"));
    assert_eq!(buckets[0].remaining_fraction, 0.0);
    assert_eq!(buckets[0].reset_time.as_deref(), Some("1800000000"));
    assert_eq!(buckets[1].name, "每周额度");
    assert_eq!(buckets[1].window.as_deref(), Some("weekly"));
    assert_eq!(buckets[1].reset_time, None);

    // Check common window durations and null/zero fallback.
    let cases = [
        (300u64, "primary", "5 小时额度", Some("5h")),
        (10080, "secondary", "每周额度", Some("weekly")),
        (1440, "primary", "每日额度", Some("mins:1440")),
        (2880, "primary", "2 天额度", Some("mins:2880")),
        (4320, "primary", "3 天额度", Some("mins:4320")),
        (20160, "secondary", "2 周额度", Some("mins:20160")),
        (43200, "secondary", "30 天额度", Some("mins:43200")),
        (60, "primary", "1 小时额度", Some("mins:60")),
        (90, "primary", "1 小时 30 分钟额度", Some("mins:90")),
        (30, "primary", "30 分钟额度", Some("mins:30")),
        (0, "primary", "主要额度", Some("primary")),
        (0, "secondary", "次要额度", Some("secondary")),
    ];
    for (mins, key, expected_name, expected_win) in cases {
        let (name, win) = format_codex_window(mins, key);
        assert_eq!(name, expected_name, "mins={mins} key={key}");
        assert_eq!(win.as_deref(), expected_win, "mins={mins} key={key}");
    }

    // Legacy parse_usage wrapper still succeeds and filters negative resetsAt.
    let parsed = parse_usage(&json!({
        "rateLimits": {
            "limitId": "codex",
            "primary": { "usedPercent": 50, "windowDurationMins": null, "resetsAt": -5 }
        }
    }))
    .unwrap();
    assert_eq!(parsed.groups[0].buckets[0].name, "主要额度");
    assert_eq!(parsed.groups[0].buckets[0].reset_time, None);
}

#[test]
fn codex_prompt_and_replay_handle_image_anchors_and_data_urls() {
    let images = vec![
        ImageInput {
            media_type: "image/png".into(),
            data: "AAAA".into(),
            label: Some("[图片 1]".into()),
        },
        ImageInput {
            media_type: "image/jpeg".into(),
            data: "BBBB".into(),
            label: Some("[图片 2: assets/b.jpg]".into()),
        },
    ];
    let input = prompt_input("对比 [图片 1] 和 [图片 2]", &images);
    assert_eq!(input.len(), 5);
    assert_eq!(input[0], json!({"type":"text","text":"对比 [图片 1] 和 [图片 2]"}));
    assert_eq!(input[1], json!({"type":"text","text":"[图片 1]"}));
    assert_eq!(input[2], json!({"type":"image","url":"data:image/png;base64,AAAA"}));
    assert_eq!(input[3], json!({"type":"text","text":"[图片 2: assets/b.jpg]"}));
    assert_eq!(input[4], json!({"type":"image","url":"data:image/jpeg;base64,BBBB"}));

    let replayed = user_message_updates(&json!({ "type": "userMessage", "content": input }), false);
    assert_eq!(
        replayed,
        vec![
            json!({"sessionUpdate":"user_message_chunk","content":{"type":"text","text":"对比 [图片 1] 和 [图片 2]"}}),
            json!({"sessionUpdate":"user_message_chunk","content":{"type":"image","mimeType":"image/png","data":"AAAA"}}),
            json!({"sessionUpdate":"user_message_chunk","content":{"type":"image","mimeType":"image/jpeg","data":"BBBB"}}),
        ]
    );
}
