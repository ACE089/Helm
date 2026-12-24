---
name: antigravity-subagent
description: Delegate bounded coding, investigation, testing, or review work to Antigravity CLI (agy) when the user requests Antigravity or authorizes cross-agent delegation for the current task. Resume an existing Antigravity conversation for follow-up work.
---

# Delegate to Antigravity

Only delegate with the user's authorization for this task. Installing this skill, asking about Antigravity, or enabling broad tool permissions alone does not authorize delegation. Once authorized, choose the individual subtasks and parallelism within that scope. Keep unrelated work local.

## Codex sandbox

Both `run` and `resume` need writable Antigravity session storage outside the workspace, even for read-only tasks. A successful `models` query does not check this.

- In Codex `workspace-write` or `read-only` with no write access to that storage, request host approval **on the first run or resume**. Use `sandbox_permissions: "require_escalated"` on the runner command alone, with a justification explaining the delegated task and session storage requirement. Do not ask for a permanent rule. Keep unrelated commands sandboxed. If access is already available, run normally.
- If approval is denied or unavailable, stop the delegation and report the blocker. Never bypass the host's policy. If the runner stops before launch due to storage permissions, no child started. Request approval once if permitted and not already requested. Do not repeat the blocked command in the same sandbox.
- A quiet runner or an unchanged diff does not mean the child is stuck. Collect its final result before dispatching the same work again. Do not treat a quota error as evidence of a sandbox failure.

## Prepare a handoff

Run from the intended working directory. Set `RUNNER` to the path of `scripts/agy-runner.mjs` beside this skill. Use Node.js 20.3+ and an authenticated agy CLI with stream-json input and output. If authentication is missing, report the blocker to the caller.

Before delegating edits, note existing changes in each affected repository so you can distinguish the user's work during review. Define observable acceptance criteria.

Give the child a specific objective, relevant files or context, allowed changes, constraints, and a way to verify completion. Ask for a short handoff with changed files or evidence, checks run, and unresolved risks. Send only what the task needs. Omit credentials and unrelated conversation history. Keep the child within the user's scope, including any read-only restriction. Avoid further delegation unless explicitly requested.

## User images

Skip this check for text-only work. When authorized work depends on a screenshot or other user image, run this local check once. It does not launch a child or require Antigravity session storage.

```sh
node "$RUNNER" images
```

Let the runner detect Helm. Never inspect or print the bridge environment.

- `supported: false` is normal outside Helm. Skip `--image` for the rest of this session. Do not retry, troubleshoot, request permissions for image access, or look for a workaround. If your own description suffices, include it in the text handoff and continue. If the child must see the original, report that limitation and proceed only with independent work.
- `supported: true` means Helm is connected. An empty `batches` list means no images are available. Continue text-only work normally.
- If the check fails, report the connection or listing error once. Do not repeatedly probe or bypass the bridge.

Helm lists image-bearing messages in chronological order with `sentAtMs`, `imageCount` and `imageIds` in attachment order. Match the intended message and positions, including earlier turns. A null or missing ID means that attachment is unavailable. Only images sent during the current parent process are available. The cache holds up to 128 images and 64 MiB, evicting the oldest batches first.

For either `run` or `resume`, repeat `--image ID` in the desired order using only IDs needed for this task. For example, add `--image "$FIRST_ID" --image "$SECOND_ID"` to compare two screenshots. Reattach relevant originals on follow-ups. Helm supplies temporary files for that invocation and the runner checks for successful reads. Do not put paths or base64 into the prompt. If a reference is ambiguous, unavailable or unread, report the gap. Never silently substitute a description or another image.

## Choose reasoning for the subtask

- **high** by default for everyday development, unit tests, and ordinary bug fixes.
- **medium** for simple analysis, lookups, and summaries.
- **highest** for hard failures, architecture, complex debugging, cross-module refactoring, and critical design reviews. Use a planning model such as Neon or Carbon when available.
- Never select low automatically. Honor explicit model and effort choices. Consult [the model guide](references/models.md) for model selection, supported levels and exceptions.

## Run and follow up

Use a fresh unique run ID (1–64 letters, digits, underscores or hyphens) for **each** invocation, including follow-ups. Put it immediately after run or resume. Give the task a short descriptive name in the user's language.

```sh
node "$RUNNER" run --run-id auth-review-01 --name "Review retry handling" --effort high --prompt-stdin <<'TASK'
Review retry handling in the authentication module without editing files.
Return reproducible failure cases with file references and any unverified assumptions.
TASK
```

Use --model to select a specific model. A new run defaults to Gemini Helium High. When resuming, omit both model and effort to preserve the conversation selection. For a short task, use --prompt with a safely quoted argument. For multiline text use a quoted here-document or pass stdin directly. Replace example IDs with unique values.

Wait for a blocking dependency. For independent work, use the host's native parallel tool calls or background tasks, retain the handles, and collect the results before finishing. Assign disjoint write scopes. Do not edit the same files concurrently or launch concurrent turns in one conversation.

Read the final JSON and keep its conversationId. Summaries are capped at 2048 UTF-8 bytes. Ask for a focused follow-up if essential details are missing. Resume only the conversation returned for this task. Never resume the most recent session implicitly.

```sh
node "$RUNNER" resume --run-id auth-review-02 --conversation-id "$CONVERSATION_ID" --name "Verify retry limit" --prompt "Check whether the retry limit also covers timeouts. Do not edit files."
```

## Required parent review

You are responsible for final acceptance. After **every** child run, including a follow-up, failure or interruption, review its work yourself before relying on it or claiming completion. A successful exit or a child's own review is insufficient.

1. Compare the actual deliverable with the original goal, constraints and acceptance criteria. For edits, inspect the diff and new files in every affected repository. Check scope, correctness, edge cases, regressions and unintended changes. Preserve unrelated work.
2. Independently verify the key claims. Run relevant tests or reproduce the issue yourself when permitted. For analysis or review, check the cited code, data or sources and challenge the conclusion against a counterexample.
3. If review fails, inspect any partial effects. When the child is well placed to fix the issue, resume its original conversation with the specific failure, evidence, expected behavior, allowed scope and a check that should pass. Use a fresh run ID. Recheck the correction yourself. If the same failure persists without progress, stop repeating the request and investigate directly or report the blocker.
4. After parallel jobs finish, review their combined result for conflicts and interface mismatches, then run a check that exercises the integrated behavior.

For example, after reviewing an authorized implementation task, you could send this correction:

```sh
node "$RUNNER" resume --run-id retry-fix-03 --conversation-id "$CONVERSATION_ID" --name "Fix timeout retries" --prompt-stdin <<'TASK'
I reproduced four attempts in the timeout test when the configured limit is three.
Check the timeout branch in retry.ts. Keep the public API unchanged.
Add a regression test for the limit and rerun the retry suite.
Report the changed files and test outcome.
TASK
```

Keep follow-ups within the original authorization. For a review-only assignment, ask for stronger evidence or a corrected analysis without requesting edits.

In the final answer, summarize what you personally verified, any issues corrected and what remains unverified. If verification is blocked, explain the specific gap and leave that claim unconfirmed.
