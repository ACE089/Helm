# Helm — agent notes

macOS desktop GUI for agent harnesses: Claude CLI via ClaudeGuard (`127.0.0.1:17900` API, `127.0.0.1:17899` proxy) and Antigravity via ACP. Tauri 2 + React 19 + TypeScript + Vite 8 + Tailwind 4 + Zustand 5.

## Hard rules

- Every `claude` process is spawned only through `cli_env::cli_command` / `spawn_cli`: `env_clear()` and the
  Guard-provided env. No other spawn path exists. Do not add one.
- Real-message testing of `claude` is allowed. Do not log in or change the user's provider keys.
- Antigravity is a thin ACP client: declare fs/terminal capabilities false, send prompts only from user sends,
  never send background/automatic prompts or proxy agy for other features. ACP processes never receive Guard env.
- The app adds no env vars of its own to Claude. Its child env is an allowlist (`HOME USER LOGNAME SHELL TMPDIR SSH_AUTH_SOCK`)
  plus `PATH` plus every entry of Guard's `env`.
- `cli_command` refuses (`guard_rejected`) when the env lacks a non-empty `HTTP_PROXY` and `HTTPS_PROXY`.
- A host-initiated stop sets `stopped_by_host` on that process: its later events (including `exit`) are never
  delivered, so a restarted tab with the same id is not affected.
- The Guard env map never reaches the frontend. For Claude, `canLaunch = reachable && gateOpen`; sends are refused
  when the cached status is not `canLaunch`. Antigravity uses the user's environment instead.
- `--dangerously-skip-permissions` is never passed. UI mode `bypass` = CLI `default` + backend auto-allow flag.
- `provider.rs` is the only writer of `~/.claude/settings.json`: it touches only the managed env keys and
  `apiKeyHelper`, and rollback is key-wise from `applied.json`'s `beforeText`. API keys live only in the 0600
  `profiles.json` and are never serialized to the frontend.
- The app still adds no env vars to the child: a model-source profile reaches the CLI only through its own
  `~/.claude/settings.json` `env` block, so terminals get it too.
- One exception, for the one-off commit-message session only: it starts the CLI with
  `--settings {"env":{"CLAUDE_CODE_EFFORT_LEVEL":"low"}}` (`pin_effort`), because a profile-level
  `CLAUDE_CODE_EFFORT_LEVEL` in settings.json overrides `--effort`. The JSON is an argument, nothing is
  written and the user's settings are never touched.

## UI conventions

- Toolbar, header, and inline icon-only buttons (sidebar/panel toggles, refresh, pull/push, copy, back, close)
  MUST NOT render a persistent border or filled box (`border border-line bg-surface-2`) at rest; keep them
  borderless and transparent until hovered (`text-muted transition-colors hover:bg-hover hover:text-ink`),
  matching the left sidebar toggle. Reserve visible borders/fills for inputs, primary CTAs, active segmented
  tabs, or explicit hover/active states.
- Keyboard shortcuts are defined once in `src/ui/shortcuts.ts` and shared by the listener and settings.
- Keep the main chat at least 420px wide; use the fullscreen workbench layout when there is insufficient room.

## Commands

```sh
pnpm install
pnpm dev                       # Vite on http://127.0.0.1:1420 (browser preview: add ?scenario=default|edit|ask|plan|auth|gate-closed|guard-down|empty|history|provider|agy)
pnpm typecheck                 # tsc --noEmit
pnpm test                      # vitest: chat reducer on recorded mock output + history fixtures
pnpm build                     # tsc + vite build -> dist/
pnpm tauri build               # release .app (ad-hoc signed): src-tauri/target/release/bundle/macos/Helm.app

cd src-tauri
cargo test                     # unit tests + tests/session_mock.rs (SessionManager against scripts/mock-claude.mjs)
cargo test --test acp_mock     # ACP mock agent integration
cargo test --test real_agy -- --ignored --nocapture  # real agy; only with explicit authorization
cargo test -- --ignored real_cli_handshake --nocapture   # real claude, Guard env, initialize only (needs Guard running with gate open)
```

Debug builds only: `CLAUDE_HELM_CLI=/path/to/exe` overrides the CLI binary (release ignores it).

Native self-test (debug bundle only; `selftest_plan`/`selftest_report` do not exist in release):
`CLAUDE_HELM_SELFTEST=1` runs the real store and bridge (new chat → send → allow permission → wait for `turn_end`)
and writes JSON to `CLAUDE_HELM_SELFTEST_OUT` (default `/tmp/claude-helm-selftest.json`). Configure
`CLAUDE_HELM_SELFTEST_CWD`, `CLAUDE_HELM_SELFTEST_PROMPT`, `CLAUDE_HELM_SELFTEST_HARNESS` (`claude`, default, or
`antigravity`), `CLAUDE_HELM_SELFTEST_TIMEOUT_MS` (default 30000), `CLAUDE_HELM_SELFTEST_REOPEN=1` to
also list and reopen the session, `CLAUDE_HELM_SELFTEST_EXTRAS` (comma-separated `usage,sidechat,fork,delete`),
and `CLAUDE_HELM_SELFTEST_SIDE_PROMPT` for the side-chat prompt. The harness may use a mock or a real CLI; real-message tests require explicit
authorization. For a LaunchServices launch set env vars with `launchctl setenv` (then `unsetenv`), build with
`pnpm tauri build --debug`, and use `open -g "src-tauri/target/debug/bundle/macos/Helm.app"`. To use the Claude
mock set `CLAUDE_HELM_CLI=<abs>/scripts/mock-claude.mjs`; for the ACP mock use
`HELM_ACP_BIN_ANTIGRAVITY=<abs>/scripts/mock-acp-agent.mjs`.

Re-recording the mock fixtures (after changing `scripts/mock-claude.mjs`): the recorder lives outside the repo; it
spawns the mock with `--permission-mode default --model sonnet`, sends `initialize` then one prompt, answers each
`can_use_tool` with allow, and writes stdout to `src/fixtures/mock-claude/<scenario>.ndjson`.

## Layout

- `src-tauri/src/cli_env.rs` — child env allowlist, login-shell PATH (markers, 5 s timeout), the single spawn helper.
- `src-tauri/src/protocol.rs` — spawn args, user/control builders, routing of CLI stdout, `SessionEvent` (serde tags).
- `src-tauri/src/session.rs` — `SessionManager`: per-tab process, stdout reader (1 MB buffer), permission routing,
  stop (SIGTERM, SIGKILL after 2 s), `stop_all` on app exit.
- `src-tauri/src/acp.rs`, `harness.rs` — ACP JSON-RPC process manager and user-environment harness discovery.
- `scripts/mock-acp-agent.mjs` — executable ACP mock for integration tests and development.
- `src-tauri/src/history.rs` — `~/.claude/projects/*/*.jsonl` listing and loading (path must stay inside the root).
- `src-tauri/src/guard.rs` — ClaudeGuard HTTP client (no proxy, token read per call), 3 s poller in `lib.rs`.
  `GuardStatus` carries no exit IP (only country and lease). `domain_lists`/`set_domain_list` read and write
  the `chainDomains`/`directDomains` allowlists for model profiles.
- `src-tauri/src/provider.rs` — model-source profiles (`~/Library/Application Support/local.claudehelm.desktop/
  provider/{profiles,applied}.json`, 0600): pure `plan_apply`/`plan_restore`/`diff_lines` core, validation,
  `ProviderStore` IO. Commands orchestrate the Guard grants (`provider_*` in `commands.rs`, serialized by a
  mutex on `AppState`). Managed env keys include the context-window pair
  `CLAUDE_CODE_MAX_CONTEXT_TOKENS` / `CLAUDE_CODE_AUTO_COMPACT_WINDOW`.
- `src-tauri/src/external_links.rs` — http/https check; claude.ai, claude.com, anthropic.com and subdomains return
  `guard_required` (the UI copies the link instead of opening the unproxied browser).
- `src-tauri/src/selftest.rs` — debug-only self-test commands (see Commands).
- `src-tauri/src/commands.rs`, `project_files.rs` — Tauri commands; errors carry `{code, message}`.
- `src-tauri/src/worktree.rs` — Helm-owned Git worktree "spaces" (`<project>/.worktree/<name>` via
  `git worktree add`; per-repo checkouts under it for multi-repo projects), behind the `worktree_*`
  commands and `src/ui/WorktreeDialog.tsx`. The app no longer passes `--worktree` to the CLI.
- `src/bridge/` — typed bridge: `tauri.ts` (real), `mock.ts` (DEV-only browser replay, never in the prod bundle).
- `src/chat/reducer.ts` — pure reducer (the correctness core), `tool-summary.ts`, `types.ts`.
- `src/chat/acp-reducer.ts`, `acp-tool-mapping.ts` — ACP event reduction and mapping to Helm's tool vocabulary.
- `src/git/commit-message.ts`, `commit-gen.ts` — the one-off commit-message session: prompt building and
  output cleaning; the drafts and in-flight generations, kept per tab and repo outside `ReviewPane` (the
  pane unmounts whenever the workbench is collapsed or another workbench tab is selected, and a generation
  must survive that); and the task that collects diff excerpts and calls `generateCommitMessage`. That
  session runs in `default` mode on the `sonnet` tier with its effort pinned to low, with no tools, MCP
  servers or slash commands, leaves no transcript (`--no-session-persistence`, plus `deleteSession` for a
  session id it did observe), and gives up after 150 s because the CLI retries silently.
- `src/app-store.ts` — Zustand store: tabs, live-process cap (4, LRU idle stop), events flushed once per frame.
  Provider apply/restore stop every live tab first (sessions resume on the next send).
- `src/provider/diff-rows.ts` — turns `FileChange` lines (always oriented "without our config → with it") into
  display rows for the apply or restore direction.
- `src/ui/` — layout components; `ProviderPanel.tsx` + `DiffView.tsx` are the model-source modal and the
  GitHub-style red/green diff.
- `integration/` — the ClaudeGuard changes: `claude-guard-cli-env.patch` + `guard-engine.mjs.orig`,
  `claude-guard-direct-domains.patch` (the `directDomains` allowlist the `direct` route writes to), and
  `claude-guard-helm-rename.patch` (the launcher strings for the earlier rename to Claude Helm; ClaudeGuard still uses that name).

## Protocol facts

Verified against the real CLI 2.1.337 (initialize handshake only, no login):

- Spawn args accepted: `--input-format stream-json --output-format stream-json --verbose --include-partial-messages
  --replay-user-messages --permission-prompt-tool stdio --permission-mode <mode>` (+ `--model`, `--effort`, `--resume`,
  `--forward-subagent-text`, `--prompt-suggestions`, `--worktree [name]`, `--disable-slash-commands`,
  `--strict-mcp-config`, `--name <title>`).
- First stdin line `{"type":"control_request","request_id":"init-1","request":{"subtype":"initialize"}}` gets a
  `control_response` with `models[]` (5 entries), `commands[]` (62 entries), `account`, `current_permission_mode`.
  `system/init` follows the first user turn, not the handshake (ordering from the recorded not-logged-in capture).
- Permission modes supported: `default`, `auto` (official safety classifier), `acceptEdits`, `plan` (plus UI `bypass`
  mapped to CLI `default` + backend auto-allow).
- Additional Tauri commands: `cli_version` (runs `claude --version` via `cli_command` with Guard env) and
  `rename_session` (appends `custom-title` entry to the session JSONL inside `projects_root`).
- Not logged in: `assistant` with top-level `error:"authentication_failed"`, `is_api_error_message:true`, text
  `Not logged in · Please run /login`, then `result` with `is_error:true`.
- Settled from the lead's probes earlier today (not re-run here): `set_permission_mode` (default|acceptEdits|plan|auto
  succeed; `bypassPermissions` rejected unless launched in bypass), `set_model`, `interrupt` (`still_queued`),
  unknown subtype → error envelope.

Implemented but NOT verifiable without a login (follow TOKENICODE / SDK semantics; check before relying on them):

- `stream_event` partials (`message_start`, `content_block_start/delta/stop`, `message_delta`, `message_stop`).
- `control_request` `can_use_tool` (`tool_name`, `input`, `tool_use_id`, `description`, …) and our reply
  `{"type":"control_response","response":{"subtype":"success","request_id","response":{"behavior":"allow","updatedInput","toolUseID"}}}`
  or `{"behavior":"deny","message"}`.
- `control_cancel_request {request_id}`.
- AskUserQuestion answered by allow with `updatedInput = {...input, answers: {[question]: "label" | "a, b"}}`.
- ExitPlanMode answered by allow (approve) or deny + message (keep planning).
- `hook_callback` → success `{}`; any other unknown `control_request` subtype → error envelope (never a fake allow).
- `result` fields `duration_ms`, `total_cost_usd`, `usage` (incl. `cache_read_input_tokens`,
  `cache_creation_input_tokens`), `is_error`, `terminal_reason` (`interrupted` is assumed).
- `claude auth status` (no flags) prints JSON with `loggedIn` and `authMethod` (lead ran it today through the Guard env).
  `cli_auth_status` checks the fresh Guard payload's gate first, then parses stdout.
- Against 2.1.337, read off the request body the CLI sends:
  - `--effort` loses to `CLAUDE_CODE_EFFORT_LEVEL` in settings.json (flag `low`, env `max` → `effort: max`);
    the same key in `--settings` wins over it.
  - `--permission-mode plan` with `--tools ""` adds the plan workflow prompt (end the turn with
    `ExitPlanMode`) while no tool exists, so the model deliberates instead of answering.
  - With stream-json input, `--no-session-persistence` leaves nothing under `~/.claude/projects`; only the
    pid files in `~/.claude/sessions` appear, and they go away on exit.
  - MCP tools from `--mcp-config` remain available under `--tools ""`, and every call reaches the host as
    `can_use_tool` before the server sees it. Not used yet.
- Whether the CLI honours `settings.json` `env` (`ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` / model tiers)
  through Guard's proxy has not been run against a real endpoint.
- Mock-only scenarios (`scripts/mock-claude.mjs`) imitate all of the above; they prove the app's routing, not the CLI's.

## Known limits

- Phase 1: no file panel, no concurrent sends during a turn (send is disabled while running or while a permission
  request is pending).
- Block and tool statuses: `streaming | running | done | error | denied | interrupted`. `interrupted` (「未完成」) is
  used for tools with no result when history loads or the process exits; `error` when a live turn ends with them
  unresolved. Unknown stream block types become a hidden `other` block (indices stay dense).
- Effort change restarts the process with `--resume` on the next send.
- The browser preview replays recorded mock turns; it cannot exercise the real Guard or CLI.
