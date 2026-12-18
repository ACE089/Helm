# Choosing an Antigravity model

Check the available identifiers with `node "$RUNNER" models` when choosing a model. Availability varies by CLI version, account and plan. Use the exact identifier offered by the CLI with `--model`. Preserve an explicit user choice. If it is unavailable, report that constraint and available alternatives.

| Family | Role in Antigravity | Suggested delegation |
| --- | --- | --- |
| Gemini Helium | Efficient execution, high-frequency coding and parallel subtasks. High is its native default. | Default for well-defined implementation, tests and ordinary fixes. Use medium for simple analysis. |
| Gemini Hydrogen | Fast execution, also an executor in Orchestrator. | Maintenance, scripts, focused edits and verification with a settled plan. |
| Gemini Neon | Larger planner with an Extra reasoning variant. | Multi-step diagnosis, architecture, concurrency, migrations and critical reviews. Prefer highest for complex work. |
| Gemini Carbon | Larger planner suitable for sustained multi-step reasoning. | Complex debugging and cross-module design. Use its highest advertised level. |
| Orchestrator | Coordinates a planner and executor within one conversation. The planner can revisit the plan after execution feedback. | A self-contained task that needs both planning and implementation. Omit --effort. The pair's levels are configured separately by the CLI. |
| Claude Opus / Sonnet, if offered | Opus can plan and Sonnet can execute in supported Orchestrator configurations. | Use when explicitly selected or appropriate to the task. Check available variants first. |

Use high when uncertain. A skill request for `highest` means the strongest supported variant of the selected model, in order `max`, `xhigh`, `high`. The CLI calls Extra `xhigh`. Never assume that every model offers `max`. Avoid conflicting effort flags for identifiers already tied to a particular level. Do not change persistent model preferences to dispatch a subtask.

See Google's [model guide](https://antigravity.google/docs/models/), [reasoning levels](https://antigravity.google/docs/cli/commands/effort/) and [headless execution](https://antigravity.google/docs/cli/headless/).
