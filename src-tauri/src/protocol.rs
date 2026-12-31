use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const INIT_REQUEST_ID: &str = "init-1";
pub const TOOLS_NEEDING_HUMAN: [&str; 2] = ["AskUserQuestion", "ExitPlanMode"];

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandInfo {
    pub name: String,
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub argument_hint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<&'static str>,
}

impl CommandInfo {
    pub(crate) fn from_value(value: &Value, argument_hint: Option<&str>) -> Option<Self> {
        let name = value["name"].as_str()?.trim_start_matches('/');
        if name.is_empty() { return None; }
        Some(Self {
            name: name.to_owned(),
            description: value["description"].as_str().unwrap_or_default().to_owned(),
            argument_hint: argument_hint.map(str::to_owned),
            kind: None,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum UiMode {
    Default,
    Auto,
    AcceptEdits,
    Plan,
    Bypass,
}

impl UiMode {
    pub fn cli_mode(self) -> &'static str {
        match self {
            UiMode::Default | UiMode::Bypass => "default",
            UiMode::Auto => "auto",
            UiMode::AcceptEdits => "acceptEdits",
            UiMode::Plan => "plan",
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct SpawnOptions<'a> {
    pub mode: Option<UiMode>,
    pub model: Option<&'a str>,
    pub effort: Option<&'a str>,
    pub resume_session_id: Option<&'a str>,
    pub fork_session: bool,
    pub no_session_persistence: bool,
    pub disable_tools: bool,
    pub allow_questions: bool,
    pub forward_subagent_text: bool,
    pub prompt_suggestions: bool,
    pub disable_slash_commands: bool,
    pub strict_mcp_config: bool,
    pub session_name: Option<&'a str>,
    /// Effort level that must survive a `CLAUDE_CODE_EFFORT_LEVEL` entry in settings.json.
    pub pinned_effort: Option<&'a str>,
    /// Per-process fast mode override passed via `--settings` without touching `~/.claude/settings.json`.
    pub fast_mode: Option<bool>,
}

pub fn spawn_args(options: &SpawnOptions) -> Vec<String> {
    let mode = options.mode.unwrap_or(UiMode::Default);
    let mut args: Vec<String> = [
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--replay-user-messages",
        "--permission-prompt-tool",
        "stdio",
        "--permission-mode",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    args.push(mode.cli_mode().to_string());
    if let Some(model) = options.model {
        args.extend(["--model".to_string(), model.to_string()]);
    }
    if let Some(effort) = options.effort {
        args.extend(["--effort".to_string(), effort.to_string()]);
    }
    if options.pinned_effort.is_some() || options.fast_mode.is_some() {
        // `--effort` loses to `CLAUDE_CODE_EFFORT_LEVEL` in ~/.claude/settings.json, which a
        // model-source profile with a default thinking level writes. The same key in `--settings`
        // wins instead, so this one process keeps the effort it was started with. Nothing on disk
        // changes: `--settings` is read from the argument.
        let mut settings = serde_json::Map::new();
        if let Some(effort) = options.pinned_effort {
            settings.insert("env".to_string(), json!({ "CLAUDE_CODE_EFFORT_LEVEL": effort }));
        }
        if let Some(fast_mode) = options.fast_mode {
            settings.insert("fastMode".to_string(), json!(fast_mode));
        }
        args.extend(["--settings".to_string(), Value::Object(settings).to_string()]);
    }
    if let Some(session) = options.resume_session_id {
        args.extend(["--resume".to_string(), session.to_string()]);
        if options.fork_session {
            args.push("--fork-session".to_string());
        }
    }
    if options.no_session_persistence {
        args.push("--no-session-persistence".to_string());
    }
    if options.disable_tools {
        args.extend(["--tools".to_string(), if options.allow_questions { "AskUserQuestion".into() } else { String::new() }]);
    }
    if options.forward_subagent_text {
        args.push("--forward-subagent-text".to_string());
    }
    if options.prompt_suggestions {
        args.push("--prompt-suggestions".to_string());
    }
    if options.disable_slash_commands {
        args.push("--disable-slash-commands".to_string());
    }
    if options.strict_mcp_config {
        args.push("--strict-mcp-config".to_string());
    }
    if let Some(name) = options.session_name {
        let trimmed = name.trim();
        if !trimmed.is_empty() {
            args.extend(["--name".to_string(), trimmed.to_string()]);
        }
    }
    args
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImageInput {
    pub media_type: String,
    pub data: String,
    pub label: Option<String>,
}

pub fn image_anchor_text(image: &ImageInput) -> Option<&str> {
    image.label.as_deref().map(str::trim).filter(|s| !s.is_empty())
}

pub fn parse_image_anchor(text: &str) -> Option<(usize, bool)> {
    let trimmed = text.trim();
    let inner = trimmed.strip_prefix('[')?.strip_suffix(']')?;
    let rest = inner
        .strip_prefix("图片 ")
        .or_else(|| inner.strip_prefix("Image "))
        .or_else(|| inner.strip_prefix("画像 "))
        .or_else(|| inner.strip_prefix("이미지 "))?;
    let (digits, has_path) = match rest.split_once(": ") {
        Some((num, path)) => {
            if path.is_empty() || path.contains('\n') || path.contains('\r') {
                return None;
            }
            (num, true)
        }
        None => (rest, false),
    };
    if digits.is_empty() || digits.starts_with('0') || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let index = digits.parse::<usize>().ok()?;
    (index >= 1).then_some((index, has_path))
}

pub fn is_image_anchor_block_at(blocks: &[Value], index: usize) -> bool {
    let Some(current) = blocks.get(index) else {
        return false;
    };
    let Some(next) = blocks.get(index + 1) else {
        return false;
    };
    let is_image = |block: &Value| {
        matches!(
            block.get("type").and_then(Value::as_str),
            Some("image" | "localImage")
        )
    };
    if current.get("type").and_then(Value::as_str) != Some("text") || !is_image(next) {
        return false;
    }
    let Some(text) = current.get("text").and_then(Value::as_str) else {
        return false;
    };
    let Some((anchor_index, has_path)) = parse_image_anchor(text) else {
        return false;
    };
    let mut total_images = 0usize;
    let mut next_ordinal = 0usize;
    for (i, block) in blocks.iter().enumerate() {
        if !is_image(block) {
            continue;
        }
        total_images += 1;
        if i == index + 1 {
            next_ordinal = total_images;
        }
    }
    anchor_index == next_ordinal && (total_images >= 2 || has_path)
}

pub fn initialize_request() -> Value {
    control_request(INIT_REQUEST_ID, json!({ "subtype": "initialize" }))
}

pub fn user_message(text: &str, images: &[ImageInput]) -> Value {
    let content = if images.is_empty() {
        Value::String(text.to_string())
    } else {
        let mut blocks = Vec::new();
        if !text.is_empty() {
            blocks.push(json!({ "type": "text", "text": text }));
        }
        for image in images {
            if let Some(anchor) = image_anchor_text(image) {
                blocks.push(json!({ "type": "text", "text": anchor }));
            }
            blocks.push(json!({
                "type": "image",
                "source": { "type": "base64", "media_type": image.media_type, "data": image.data }
            }));
        }
        Value::Array(blocks)
    };
    json!({ "type": "user", "message": { "role": "user", "content": content } })
}

pub fn control_request(request_id: &str, request: Value) -> Value {
    json!({ "type": "control_request", "request_id": request_id, "request": request })
}

pub fn set_permission_mode(request_id: &str, mode: UiMode) -> Value {
    control_request(
        request_id,
        json!({ "subtype": "set_permission_mode", "mode": mode.cli_mode() }),
    )
}

pub fn set_model(request_id: &str, model: Option<&str>) -> Value {
    let mut request = json!({ "subtype": "set_model" });
    if let Some(model) = model {
        request["model"] = json!(model);
    }
    control_request(request_id, request)
}

pub fn set_fast_mode(request_id: &str, enabled: bool) -> Value {
    control_request(
        request_id,
        json!({
            "subtype": "apply_flag_settings",
            "settings": { "fastMode": enabled }
        }),
    )
}

pub fn interrupt(request_id: &str) -> Value {
    control_request(request_id, json!({ "subtype": "interrupt" }))
}

pub fn allow_response(
    request_id: &str,
    updated_input: &Value,
    tool_use_id: &str,
    updated_permissions: Option<&Value>,
) -> Value {
    let mut response = json!({
        "behavior": "allow",
        "updatedInput": updated_input,
        "toolUseID": tool_use_id,
    });
    if let Some(perms) = updated_permissions.filter(|v| !v.is_null()) {
        response["updatedPermissions"] = perms.clone();
    }
    success_response(request_id, response)
}

pub fn deny_response(request_id: &str, message: &str, interrupt: bool) -> Value {
    let mut response = json!({ "behavior": "deny", "message": message });
    if interrupt {
        response["interrupt"] = json!(true);
    }
    success_response(request_id, response)
}

pub fn success_response(request_id: &str, response: Value) -> Value {
    json!({
        "type": "control_response",
        "response": { "subtype": "success", "request_id": request_id, "response": response }
    })
}

pub fn error_response(request_id: &str, error: &str) -> Value {
    json!({
        "type": "control_response",
        "response": { "subtype": "error", "request_id": request_id, "error": error }
    })
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionRequest {
    pub request_id: String,
    pub tool_name: String,
    pub input: Value,
    pub tool_use_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decision_reason: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission_suggestions: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "value", rename_all = "camelCase")]
pub enum AutoCompactOverride {
    Tokens(u64),
    Percent(f64),
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all_fields = "camelCase")]
pub enum SessionEvent {
    #[serde(rename = "acp_preview")]
    AcpPreview { session_id: String, messages: Vec<crate::antigravity_subagents::PreviewMessage> },
    #[serde(rename = "external_subagent")]
    ExternalSubagent { update: Value },
    #[serde(rename = "acp_ready")]
    AcpReady {
        session_id: String,
        loaded: bool,
        agent_name: Option<String>,
        agent_version: Option<String>,
        config_options: Value,
        supports_images: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        auto_compact_override: Option<AutoCompactOverride>,
    },
    #[serde(rename = "acp_update")]
    AcpUpdate { update: Value },
    #[serde(rename = "acp_config")]
    AcpConfig { config_options: Value },
    #[serde(rename = "acp_permission")]
    AcpPermission { request_id: String, tool_call: Value, options: Value },
    #[serde(rename = "acp_question")]
    AcpQuestion { request_id: String, message: String, questions: Value },
    #[serde(rename = "acp_turn_end")]
    AcpTurnEnd { stop_reason: String, usage: Option<Value> },
    #[serde(rename = "acp_error")]
    AcpError { during: String, code: Option<i64>, message: String, auth_required: bool },
    #[serde(rename = "cli")]
    Cli { value: Value },
    #[serde(rename = "init")]
    Init { response: Value },
    #[serde(rename = "permission_request")]
    PermissionRequest(PermissionRequest),
    #[serde(rename = "permission_cancelled")]
    PermissionCancelled { request_id: String },
    #[serde(rename = "control_error")]
    ControlError {
        request_id: Option<String>,
        error: String,
    },
    #[serde(rename = "stderr")]
    Stderr { line: String },
    #[serde(rename = "token_speed")]
    TokenSpeed { output_tokens: u64, duration_ms: u64 },
    #[serde(rename = "exit")]
    Exit { code: Option<i32> },
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentSummary {
    pub id: String,
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_subagent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_use_id: Option<String>,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_activity: Option<String>,
    pub inspectable: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadedSubagentSession {
    pub protocol: String,
    pub subagent_id: String,
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_started_at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unchanged: Option<bool>,
    pub updates: Vec<Value>,
    pub claude_lines: Vec<Value>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Routed {
    ToolPermission(PermissionRequest),
    HookCallback { request_id: String },
    UnsupportedControl { request_id: String, subtype: String },
    Cancel { request_id: String },
    InitResponse(Value),
    ControlError { request_id: Option<String>, error: String },
    Cli,
}

pub fn classify(message: &Value) -> Routed {
    match message.get("type").and_then(Value::as_str) {
        Some("control_request") => classify_control_request(message),
        Some("control_cancel_request") => Routed::Cancel {
            request_id: str_field(message, "request_id"),
        },
        Some("control_response") => classify_control_response(message),
        _ => Routed::Cli,
    }
}

fn classify_control_request(message: &Value) -> Routed {
    let request_id = str_field(message, "request_id");
    let request = message.get("request").cloned().unwrap_or(Value::Null);
    let subtype = str_field(&request, "subtype");
    match subtype.as_str() {
        "can_use_tool" => Routed::ToolPermission(PermissionRequest {
            request_id,
            tool_name: str_field(&request, "tool_name"),
            input: request.get("input").cloned().unwrap_or_else(|| json!({})),
            tool_use_id: str_field(&request, "tool_use_id"),
            description: opt_string(&request, "description"),
            decision_reason: request.get("decision_reason").cloned(),
            permission_suggestions: request.get("permission_suggestions").cloned(),
            agent_id: opt_string(&request, "agent_id"),
        }),
        "hook_callback" => Routed::HookCallback { request_id },
        _ => Routed::UnsupportedControl { request_id, subtype },
    }
}

fn classify_control_response(message: &Value) -> Routed {
    let response = message.get("response").cloned().unwrap_or(Value::Null);
    let request_id = opt_string(&response, "request_id");
    if response.get("subtype").and_then(Value::as_str) == Some("error") {
        return Routed::ControlError {
            request_id,
            error: str_field(&response, "error"),
        };
    }
    if request_id.as_deref() == Some(INIT_REQUEST_ID) {
        return Routed::InitResponse(response.get("response").cloned().unwrap_or(Value::Null));
    }
    Routed::Cli
}

fn str_field(value: &Value, key: &str) -> String {
    value.get(key).and_then(Value::as_str).unwrap_or_default().to_string()
}

fn opt_string(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(String::from)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spawn_args_use_stdio_permission_tool_and_no_bypass_flag() {
        let args = spawn_args(&SpawnOptions {
            mode: Some(UiMode::Bypass),
            model: Some("sonnet"),
            effort: Some("high"),
            resume_session_id: Some("abc"),
            ..Default::default()
        });
        let joined = args.join(" ");
        assert!(joined.contains("--permission-prompt-tool stdio"));
        assert!(joined.contains("--permission-mode default"));
        assert!(joined.contains("--model sonnet --effort high --resume abc"));
        assert!(!joined.contains("--fork-session"));
        assert!(!joined.contains("--no-session-persistence"));
        assert!(!joined.contains("--tools"));
        assert!(!joined.contains("--settings"));
        assert!(!joined.contains("dangerously-skip-permissions"));
    }

    #[test]
    fn pinned_effort_is_passed_as_a_settings_argument() {
        let pinned = spawn_args(&SpawnOptions {
            mode: Some(UiMode::Default),
            effort: Some("low"),
            pinned_effort: Some("low"),
            ..Default::default()
        });
        let pos = pinned.iter().position(|arg| arg == "--settings").unwrap();
        assert_eq!(pinned[pos + 1], r#"{"env":{"CLAUDE_CODE_EFFORT_LEVEL":"low"}}"#);
        // The JSON is one argument (it never reaches a shell) and nothing but the effort key is set.
        assert_eq!(pinned.len(), pos + 2);
        assert_eq!(pinned.iter().filter(|arg| *arg == "--settings").count(), 1);

        let unpinned = spawn_args(&SpawnOptions {
            mode: Some(UiMode::Default),
            effort: Some("low"),
            ..Default::default()
        });
        assert!(!unpinned.contains(&"--settings".to_string()));
        assert!(!unpinned.iter().any(|arg| arg.contains("CLAUDE_CODE_EFFORT_LEVEL")));
    }

    #[test]
    fn fast_mode_is_merged_into_a_single_settings_argument() {
        let fast_only = spawn_args(&SpawnOptions {
            fast_mode: Some(true),
            ..Default::default()
        });
        let pos = fast_only.iter().position(|arg| arg == "--settings").unwrap();
        let parsed: Value = serde_json::from_str(&fast_only[pos + 1]).unwrap();
        assert_eq!(parsed, json!({ "fastMode": true }));
        assert_eq!(fast_only.iter().filter(|arg| *arg == "--settings").count(), 1);

        let combined = spawn_args(&SpawnOptions {
            effort: Some("high"),
            pinned_effort: Some("high"),
            fast_mode: Some(false),
            ..Default::default()
        });
        let pos = combined.iter().position(|arg| arg == "--settings").unwrap();
        let parsed: Value = serde_json::from_str(&combined[pos + 1]).unwrap();
        assert_eq!(parsed, json!({ "env": { "CLAUDE_CODE_EFFORT_LEVEL": "high" }, "fastMode": false }));
        assert_eq!(combined.iter().filter(|arg| *arg == "--settings").count(), 1);

        let req = set_fast_mode("ctl-9", true);
        assert_eq!(req["type"], "control_request");
        assert_eq!(req["request_id"], "ctl-9");
        assert_eq!(req["request"]["subtype"], "apply_flag_settings");
        assert_eq!(req["request"]["settings"]["fastMode"], true);
    }

    #[test]
    fn spawn_args_support_fork_ephemeral_and_disabled_tools() {
        let with_resume = spawn_args(&SpawnOptions {
            resume_session_id: Some("sess-1"),
            fork_session: true,
            no_session_persistence: true,
            disable_tools: true,
            ..Default::default()
        });
        assert!(with_resume.contains(&"--fork-session".to_string()));
        assert!(with_resume.contains(&"--no-session-persistence".to_string()));
        let tools_pos = with_resume.iter().position(|arg| arg == "--tools").unwrap();
        assert_eq!(with_resume[tools_pos + 1], "");
        let questions = spawn_args(&SpawnOptions { disable_tools: true, allow_questions: true, ..Default::default() });
        let tools_pos = questions.iter().position(|arg| arg == "--tools").unwrap();
        assert_eq!(questions[tools_pos + 1], "AskUserQuestion");
        assert!(!with_resume.iter().any(|arg| arg.contains("dangerously-skip-permissions")));

        let without_resume = spawn_args(&SpawnOptions {
            resume_session_id: None,
            fork_session: true,
            no_session_persistence: false,
            disable_tools: false,
            ..Default::default()
        });
        assert!(!without_resume.contains(&"--fork-session".to_string()));
        assert!(!without_resume.contains(&"--no-session-persistence".to_string()));
        assert!(!without_resume.contains(&"--tools".to_string()));
        assert!(!without_resume.iter().any(|arg| arg.contains("dangerously-skip-permissions")));
    }

    #[test]
    fn bypass_is_sent_to_cli_as_default_mode() {
        assert_eq!(UiMode::Bypass.cli_mode(), "default");
        assert_eq!(UiMode::Auto.cli_mode(), "auto");
        assert_eq!(UiMode::AcceptEdits.cli_mode(), "acceptEdits");
        assert_eq!(UiMode::Plan.cli_mode(), "plan");
        assert_eq!(serde_json::from_str::<UiMode>("\"auto\"").unwrap(), UiMode::Auto);
        assert_eq!(serde_json::to_string(&UiMode::Auto).unwrap(), "\"auto\"");
    }

    #[test]
    fn spawn_args_support_cli_2_1_337_flags() {
        let args = spawn_args(&SpawnOptions {
            mode: Some(UiMode::Auto),
            forward_subagent_text: true,
            prompt_suggestions: true,
            disable_slash_commands: true,
            strict_mcp_config: true,
            session_name: Some("  Feature Refactor  "),
            ..Default::default()
        });
        let mode_pos = args.iter().position(|a| a == "--permission-mode").unwrap();
        assert_eq!(args[mode_pos + 1], "auto");
        assert!(args.contains(&"--forward-subagent-text".to_string()));
        assert!(args.contains(&"--prompt-suggestions".to_string()));
        assert!(args.contains(&"--disable-slash-commands".to_string()));
        assert!(args.contains(&"--strict-mcp-config".to_string()));
        let name_pos = args.iter().position(|a| a == "--name").unwrap();
        assert_eq!(args[name_pos + 1], "Feature Refactor");
        assert!(!args.iter().any(|a| a.contains("--worktree")));
        assert!(!args.iter().any(|a| a.contains("dangerously-skip-permissions")));

        // Whitespace session_name -> omitted
        let bare = spawn_args(&SpawnOptions {
            session_name: Some("   "),
            ..Default::default()
        });
        assert!(!bare.contains(&"--name".to_string()));
    }

    #[test]
    fn allow_response_includes_updated_permissions_only_when_present() {
        let plain = allow_response("r1", &json!({"command": "ls"}), "tu1", None);
        let resp = &plain["response"]["response"];
        assert_eq!(resp["behavior"], "allow");
        assert_eq!(resp["toolUseID"], "tu1");
        assert!(resp.get("updatedPermissions").is_none());

        let perms = json!([{"type": "addRules", "behavior": "allow", "destination": "session"}]);
        let with_perms = allow_response("r2", &json!({"command": "ls"}), "tu2", Some(&perms));
        assert_eq!(with_perms["response"]["response"]["updatedPermissions"], perms);
    }

    #[test]
    fn deny_response_sets_interrupt_flag_only_when_requested() {
        let plain = deny_response("r1", "no", false);
        assert_eq!(plain["response"]["response"]["behavior"], "deny");
        assert_eq!(plain["response"]["response"]["message"], "no");
        assert!(plain["response"]["response"].get("interrupt").is_none());

        let interrupting = deny_response("r2", "steer", true);
        assert_eq!(interrupting["response"]["response"]["behavior"], "deny");
        assert_eq!(interrupting["response"]["response"]["message"], "steer");
        assert_eq!(interrupting["response"]["response"]["interrupt"], true);
    }

    #[test]
    fn text_and_image_user_message_puts_text_block_first() {
        let image = ImageInput { media_type: "image/png".into(), data: "AAAA".into(), label: None };
        let msg = user_message("look", &[image]);
        let blocks = msg["message"]["content"].as_array().unwrap();
        assert_eq!(blocks[0]["type"], "text");
        assert_eq!(blocks[1]["source"]["media_type"], "image/png");
    }

    #[test]
    fn labeled_images_interleave_anchors_and_strip_cleanly() {
        let images = vec![
            ImageInput { media_type: "image/png".into(), data: "AAA".into(), label: Some("[图片 1]".into()) },
            ImageInput { media_type: "image/jpeg".into(), data: "BBB".into(), label: Some("[图片 2: assets/a.jpg]".into()) },
        ];
        let msg = user_message("compare [图片 1] and [图片 2]", &images);
        let blocks = msg["message"]["content"].as_array().unwrap();
        assert_eq!(blocks.len(), 5);
        assert_eq!(blocks[0], json!({ "type": "text", "text": "compare [图片 1] and [图片 2]" }));
        assert_eq!(blocks[1], json!({ "type": "text", "text": "[图片 1]" }));
        assert_eq!(blocks[2]["type"], "image");
        assert_eq!(blocks[3], json!({ "type": "text", "text": "[图片 2: assets/a.jpg]" }));
        assert_eq!(blocks[4]["type"], "image");

        assert!(!is_image_anchor_block_at(blocks, 0));
        assert!(is_image_anchor_block_at(blocks, 1));
        assert!(!is_image_anchor_block_at(blocks, 2));
        assert!(is_image_anchor_block_at(blocks, 3));

        // Single pathless image whose user text happens to be "[图片 1]" must NOT be treated as an anchor.
        let single_user_text = vec![
            json!({ "type": "text", "text": "[图片 1]" }),
            json!({ "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": "AAA" } }),
        ];
        assert!(!is_image_anchor_block_at(&single_user_text, 0));

        // Single image WITH path anchor IS treated as an anchor.
        let single_path_anchor = vec![
            json!({ "type": "text", "text": "[图片 1: assets/a.png]" }),
            json!({ "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": "AAA" } }),
        ];
        assert!(is_image_anchor_block_at(&single_path_anchor, 0));
    }

    #[test]
    fn plain_user_message_uses_string_content() {
        let msg = user_message("hi", &[]);
        assert_eq!(msg["message"]["content"], "hi");
    }

    #[test]
    fn can_use_tool_is_routed_as_permission_request() {
        let msg = json!({"type":"control_request","request_id":"r1","request":{
            "subtype":"can_use_tool","tool_name":"Bash","input":{"command":"ls"},
            "tool_use_id":"tu1","description":"list"}});
        match classify(&msg) {
            Routed::ToolPermission(req) => {
                assert_eq!(req.tool_name, "Bash");
                assert_eq!(req.tool_use_id, "tu1");
                assert_eq!(req.description.as_deref(), Some("list"));
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn unknown_control_subtype_gets_error_not_allow() {
        let msg = json!({"type":"control_request","request_id":"r2","request":{"subtype":"mcp_message"}});
        assert_eq!(
            classify(&msg),
            Routed::UnsupportedControl { request_id: "r2".into(), subtype: "mcp_message".into() }
        );
    }

    #[test]
    fn init_success_and_errors_route_to_their_events() {
        let ok = json!({"type":"control_response","response":{"subtype":"success","request_id":"init-1","response":{"models":[]}}});
        assert!(matches!(classify(&ok), Routed::InitResponse(_)));
        let err = json!({"type":"control_response","response":{"subtype":"error","request_id":"sp-1","error":"nope"}});
        assert_eq!(
            classify(&err),
            Routed::ControlError { request_id: Some("sp-1".into()), error: "nope".into() }
        );
    }

    #[test]
    fn stream_lines_are_passed_through_as_cli() {
        let msg = json!({"type":"stream_event","event":{"type":"message_start"}});
        assert_eq!(classify(&msg), Routed::Cli);
    }

    #[test]
    fn permission_event_serializes_with_kind_and_camel_case() {
        let event = SessionEvent::PermissionRequest(PermissionRequest {
            request_id: "r".into(),
            tool_name: "Edit".into(),
            input: json!({}),
            tool_use_id: "t".into(),
            description: None,
            decision_reason: None,
            permission_suggestions: None,
            agent_id: None,
        });
        let value = serde_json::to_value(&event).unwrap();
        assert_eq!(value["kind"], "permission_request");
        assert_eq!(value["toolName"], "Edit");
        assert_eq!(value["toolUseId"], "t");
    }
}
