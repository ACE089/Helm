---
name: helm-automation
description: Create, inspect, or update one-click automation script cards in Helm (for builds, checks, packaging, cleanup, or repeatable shell workflows) when the user asks to save or modify a Helm automation.
---

# Helm Automation Skill

Use this skill when the user wants to turn a repeatable workflow (such as building, packaging, running release checks, or cleaning caches) into a one-click automation card in Helm, or modify an existing Helm automation.

## Safety & Scope Rules

- **Definitions only, never run**: This skill creates, lists, reads, and updates automation definition files. It has **no** run command. Do not execute the automation command unless the user separately asks you to test or run commands directly in the session. Tell the user to review, trust, and run the card in Helm's **Automations** page.
- **Zero temporary files**: Pass the JSON payload via `--stdin` using a quoted heredoc (`<<'JSON'`). Never write temporary `draft.json` files into the project workspace.
- **Zero secrets**: Never place API keys, tokens, passwords, private endpoints, or credentials into `command` or `env`. Any `env` key containing `KEY`, `TOKEN`, `SECRET`, or `PASSWORD` is rejected during validation; rely on the user's own login shell environment instead.
- **Shared repository hygiene**: When saving to `project-shared` (`<repo>/.helm/automations/<slug>.json`), never include machine-local absolute paths, usernames, or private hostnames. Default to `project-local` unless the user explicitly asks to share the automation with the repository or save it globally.

## Codex Sandbox Note

`project-local` (the default) and `global` store definitions under `~/Library/Application Support/local.helm.desktop/automations/`, which lies outside the project workspace.

- In Codex `workspace-write` or `read-only` sandboxes without write access to that directory, request host escalation (`sandbox_permissions: "require_escalated"`) **on the `helm-automation.mjs` command alone**, explaining that it saves or reads the Helm automation definition in Helm's local app-data directory.
- `project-shared` writes inside `<repo>/.helm/automations/` and works within normal workspace-write permissions.

## Prepare the Definition

1. Inspect the target repository first (`package.json`, `Cargo.toml`, `Makefile`, `scripts/`, etc.) so the command, `cwd`, parameters, timeout, and output `artifacts` match the real project setup.
2. In a multi-repo workspace, pass `--project` pointing to the specific repository root (or workspace root if the script coordinates multiple repositories) rather than guessing relative parent paths.
3. Reference parameters **only** through `$HELM_PARAM_<KEY>` environment variables in shell syntax—never via string interpolation:
   - `boolean`: set to `"1"` when checked, unset when unchecked (check with `[ -n "${HELM_PARAM_SKIP_TESTS:-}" ]`).
   - `text` / `select`: set to the string value (`"${HELM_PARAM_TARGET}"`).

## Schema 1 Reference

```json
{
  "schema": 1,
  "name": "Build App",
  "description": "Run typecheck and tests, then build the desktop bundle",
  "command": "pnpm typecheck && { [ -n \"${HELM_PARAM_SKIP_TESTS:-}\" ] || pnpm test; } && pnpm tauri build",
  "cwd": ".",
  "params": [
    {
      "key": "SKIP_TESTS",
      "label": "Skip tests",
      "type": "boolean",
      "default": false
    }
  ],
  "env": {},
  "confirm": false,
  "timeoutMinutes": 60,
  "artifacts": [
    "src-tauri/target/release/bundle/macos/Helm.app"
  ]
}
```

Field constraints:
- `schema`: must be `1`.
- `name`: required non-empty string (up to 120 chars).
- `command`: required non-empty shell script executed with `$SHELL -l -c <command>` in the user's login environment with stdin closed.
- `cwd`: relative to `--project` (cannot escape the project root with `..`). Only `global` automations may use an absolute `cwd` (defaulting to `.` in the user's home directory).
- `params`: optional array of `{ key, label, type: "text" | "select" | "boolean", default?, options?, required? }`. `key` must match `^[A-Z][A-Z0-9_]{0,63}$`. `select` requires non-empty `options`.
- `env`: optional object of non-secret string environment variables (keys cannot start with `HELM_PARAM_` or contain `KEY`, `TOKEN`, `SECRET`, or `PASSWORD`).
- `confirm`: boolean (`true` prompts the user for confirmation before running).
- `timeoutMinutes`: optional integer `1..1440` (default `60`).
- `artifacts`: optional relative (or `~`/absolute for local/global scripts) output paths that Helm can reveal in Finder after a successful run.

## Commands

Set `SCRIPT` to `scripts/helm-automation.mjs` beside this `SKILL.md`.

### 1. List existing automations (before modifying or checking duplicates)

```sh
node "$SCRIPT" list --project "$PROJECT_DIR"
```

### 2. Read an existing automation definition

```sh
node "$SCRIPT" get --location project-local --project "$PROJECT_DIR" --slug build-app
```

### 3. Create or update an automation

Pass `--slug` (matching `^[a-z0-9][a-z0-9_-]{0,63}$`) to give the file a clean stable name or update an existing automation in place:

```sh
node "$SCRIPT" save --location project-local --project "$PROJECT_DIR" --slug build-app --stdin <<'JSON'
{
  "schema": 1,
  "name": "Build App",
  "description": "Run typecheck and tests, then build the desktop bundle",
  "command": "pnpm typecheck && pnpm test && pnpm tauri build",
  "cwd": ".",
  "params": [],
  "confirm": false,
  "timeoutMinutes": 60,
  "artifacts": ["src-tauri/target/release/bundle/macos/Helm.app"]
}
JSON
```

Locations:
- `project-local` (default, requires `--project`): machine-local to this project, not tracked by Git.
- `project-shared` (requires `--project`): saved to `<project>/.helm/automations/<slug>.json` for sharing in Git.
- `global` (omit `--project`): available across all projects in Helm.

After saving, report the automation name and storage location concisely and remind the user they can review, trust, and run it in Helm's **Automations** page.
