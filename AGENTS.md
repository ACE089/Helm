# Helm — agent guide

## 1. What Helm is

**Helm is an AI-native development workbench (Agent Development Environment, ADE).**

The user opens their computer each day, enters Helm, and can do the whole job there: requirements
analysis, solution design, coding, debugging, testing, review, commit, release, and coordinating
multiple AI agents. Over time they should even need to open an IDE, a terminal, a browser or a Git
client less and less.

### Workspaces

A workspace is a local folder the user picks. Helm supports two shapes:

- **Single repo**: the folder itself is a Git repository.
- **Multi-repo**: the folder is not a Git repository but contains several of them. People on real
  projects often work this way, so Helm supports it specifically and discovers the repositories
  inside (two levels deep by default).

Every Git-related feature (Review, commit, pull and push, Worktree spaces, snapshots) must support
both shapes. Do not design or verify for the single-repo case only.

### Structure

Helm is a macOS desktop app: Tauri 2 (Rust backend) + React 19 + TypeScript + Vite + Tailwind 4 +
Zustand. It currently drives two agents, called harnesses in the code: Claude (the Claude CLI,
launched with the proxy environment that ClaudeGuard provides) and Antigravity (`agy`, over ACP).
ClaudeGuard is a separate local proxy gateway; on this machine it lives in the sibling directory
`../claude-guard`.

Frontend, `src/`:

- `app-store.ts`: global state (Zustand): tabs, sessions, the right-side workbench.
- `bridge/`: typed bridge between the frontend and Rust; `mock.ts` is only for the browser preview.
- `chat/`: the chat core, which turns an agent's event stream into messages and tool calls.
- `review/`, `git/`: change review (snapshots, checkpoints, read progress), commit-message
  generation, diff handling.
- `provider/`: model sources, for connecting custom model services.
- `ui/`: UI components: sidebar, chat, composer, right-side workbench (Review, Files, Side chat),
  settings.

Backend, `src-tauri/src/`:

- `commands.rs`, `lib.rs`: Tauri command entry points and their registration.
- `session.rs`, `protocol.rs`, `cli_env.rs`: process management, protocol and launch environment
  for the Claude CLI.
- `acp.rs`, `harness.rs`: process management and discovery for Antigravity.
- `git_ops.rs`, `review_ledger.rs`, `worktree.rs`: repository discovery; status, diff, commit and
  sync; workspace snapshots; Worktree spaces.
- `project_files.rs`, `history.rs`, `extensions.rs`: file browsing and search, session history,
  the skill and plugin lists.
- `provider.rs`, `guard.rs`: reading and writing the model-source configuration, the ClaudeGuard
  client.

Other:

- `src-tauri/tests/`: Rust integration tests.
- `scripts/`: mock agents (`mock-claude.mjs`, `mock-acp-agent.mjs`) for tests and development.
- `integration/`: patches for ClaudeGuard.

## 2. Commands

Run these from the repository root. If `cargo` is not found, run `source "$HOME/.cargo/env"` first
(on this machine cargo is not on the default PATH).

```sh
pnpm install
pnpm dev          # browser preview with mock data: http://127.0.0.1:1420
pnpm typecheck    # tsc --noEmit
pnpm test         # vitest
pnpm tauri build  # release build
```

Release app path: `src-tauri/target/release/bundle/macos/Helm.app`

Rust tests:

```sh
cd src-tauri
cargo test                  # unit tests and mock integration tests
cargo test --test acp_mock  # the ACP mock agent only

# Real agy. Run only with explicit authorization:
cargo test --test real_agy -- --ignored --nocapture

# Real Claude in the Guard environment, initialize only. Needs Guard running with its gate open:
cargo test -- --ignored real_cli_handshake --nocapture
```

## 3. Deploy when a feature is done

When a feature the user asked for is finished and verified, package it and deploy it to
`/Applications` without asking, so the user can use it right away:

```sh
pnpm tauri build
rsync -a --delete src-tauri/target/release/bundle/macos/Helm.app/ /Applications/Helm.app/
```

Keep the trailing `/` on both paths.

Do not quit or restart the running Helm: you are probably running inside it, and a restart
interrupts every session. Replacing the app bundle does not affect the running process. The new
version takes effect on the next launch, so remind the user to restart Helm after you deploy.

## 4. Frontend design

**Good design adapts to the user.** Keep the interface as simple as possible: when something can be
handled silently in the background, do not turn it into something the user has to see, understand
or click.

- Before adding any visible element (a button, a toggle, a hint, an extra step), confirm that the
  user really needs it. If the default behavior already solves the problem, do not add a control
  for it.
- A real counter-example: clicking a file path opens the Review view, and coming back used to lose
  the original position. The right fix was to return to that position automatically, and that was
  done. But the same change also added a "jump back to the original position" button to the Review
  view. The user gets back to the original position without ever clicking it, so the button was
  unnecessary and only made the page more complex. In cases like this, build only the silent part.
- Toolbar, header, and inline icon-only buttons (sidebar/panel toggles, refresh, pull/push, copy,
  back, close) MUST NOT render a persistent border or filled box
  (`border border-line bg-surface-2`) at rest; keep them borderless and transparent until hovered
  (`text-muted transition-colors hover:bg-hover hover:text-ink`), matching the left sidebar toggle.
  Reserve visible borders/fills for inputs, primary CTAs, active segmented tabs, or explicit
  hover/active states.

## 5. How to work

Unless the user explicitly asks for another language, respond in Chinese.

### Think before coding

- State your assumptions explicitly. If the request is unclear or has more than one reasonable
  reading, confirm with the user before implementing.
- Prefer the simpler approach, and point out the key tradeoffs or a better path when it matters.

### Simplicity first

- Implement only what was explicitly asked for. Avoid speculative features, abstractions for
  one-off code, and configurability nobody requested.
- Match the solution to the complexity of the problem; remove complexity that is not needed.

### Goal-driven execution

- Before implementing, define success criteria that can be verified, and choose a verification
  method that fits the change.
- For multi-step work, write a short plan with a verification check for each step.

### Align on requirements before building

Before building a feature, ask the user about anything in the feature or the requirement that is
unclear or that you think could be read more than one way. Offer the alternative solutions, say
which one you recommend, and explain how they differ and what each one would affect, so that you
and the user are aligned.

- **Check the code before asking.** Facts that can be confirmed by reading the code, the
  configuration or the commit history are yours to look up. Sometimes you also need to explain the
  current state of the code to the user so that they can decide accurately.
- **Limit the number and depth.** Ask at most 1–5 non-obvious questions per round, ordered by
  dependency: upstream decisions first, downstream details after.
- **Give a recommended default.** Every question must come with clear options, with the one you
  recommend marked `[推荐]` and the reason given, so the user can confirm quickly by replying
  "按推荐".

## 6. Security red lines

These constraints are hard to see from the code, and breaking one means Claude traffic bypasses
ClaudeGuard or a key leaks. Follow them whenever you touch the related code:

- **Claude launches only through ClaudeGuard.** Every `claude` process is spawned only through
  `cli_env::cli_command` / `spawn_cli`. They clear the environment and pass only the allowlisted
  variables, `PATH` and the environment Guard provides, and they refuse to launch when `HTTP_PROXY`
  or `HTTPS_PROXY` is missing. Do not add another spawn path, and do not add Helm's own variables
  to the child environment.
- **Never pass `--dangerously-skip-permissions` to Claude.** The "全放行" (bypass) mode in the UI is
  the CLI's `default` mode plus automatic approval in the backend.
- **Antigravity is a thin ACP client.** It runs with the user's own environment and never receives
  the Guard environment. It declares the fs and terminal capabilities as false. It sends a prompt
  only when the user sends one: no background or automatic prompts, and no using `agy` to implement
  other features.
- **Configuration and keys.** Only `provider.rs` writes `~/.claude/settings.json`, and it touches
  only the env keys it manages and `apiKeyHelper`. API keys are stored only in `profiles.json`
  (mode 0600) and never reach the frontend, and neither does the Guard environment.
- **Testing.** Real-message testing of `claude` is allowed, but do not log in and do not change the
  user's model-source keys.
