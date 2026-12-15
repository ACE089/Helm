import type { Block } from "./types";

export interface PlanStep {
  title: string;
  status: "pending" | "in_progress" | "completed" | "cancelled";
}

export interface TurnPlan {
  steps: PlanStep[];
  description?: string;
}

function statusOf(value: unknown): PlanStep["status"] | undefined {
  switch (value) {
    case "done": case "completed": return "completed";
    case "inProgress": case "in_progress": return "in_progress";
    case "pending": return "pending";
    case "cancelled": case "canceled": return "cancelled";
  }
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

// Snapshots replace the entire list, including an explicit empty list.
export function planSteps(value: unknown): PlanStep[] | undefined {
  if (!Array.isArray(value) || value.length > 200) return;
  const steps: PlanStep[] = [];
  for (const row of value) {
    if (!row || typeof row !== "object") return;
    const title = text(row.content) ?? text(row.title) ?? text(row.step);
    const status = statusOf(row.status);
    if (!title || !status) return;
    steps.push({ title, status });
  }
  return steps;
}

// Built fresh from immutable blocks so replay, rewind and failed tools can
// never leave a stale checklist in another turn.
export class TurnPlanBuilder {
  private steps: PlanStep[] = [];
  private description?: string;
  private tasks = new Map<string, PlanStep>();

  consume(block: Block): boolean {
    if (block.kind === "plan") {
      this.tasks.clear();
      this.steps = block.steps;
      this.description = block.description;
      return true;
    }
    if (block.kind !== "tool" || block.pluginTool || (block.status !== "done" && block.status !== "running")) return false;
    const { name, input } = block;
    // Standard ACP tool calls can provide a title without a separate name.
    const tool = name === "tool" ? text(input.title)?.replace(/^Run /i, "") : name;
    switch (tool) {
      case "update_steps":
      case "update_plan":
      case "TodoWrite":
      case "todowrite": {
        const steps = planSteps(input.steps ?? input.plan ?? input.todos);
        if (!steps) return false;
        this.steps = steps;
        this.tasks.clear();
        return true;
      }
      case "exit_plan_mode":
      case "ExitPlanMode": {
        const plan = text(input.plan);
        if (!plan) return false;
        this.description = plan;
        return true;
      }
      case "TaskCreate": {
        const title = text(input.subject);
        const id = block.result?.text.match(/Task #(\d+) created/i)?.[1];
        if (!id || !title) return false;
        this.tasks.set(id, { title, status: "pending" });
        return true;
      }
      case "TaskUpdate": {
        const id = text(input.taskId);
        const task = id && this.tasks.get(id);
        if (!id || !task || block.status !== "done") return false;
        if (input.status === "deleted") {
          this.tasks.delete(id);
          return true;
        }
        const title = text(input.subject);
        const status = statusOf(input.status);
        if (!title && !status) return false;
        this.tasks.set(id, { title: title ?? task.title, status: status ?? task.status });
        return true;
      }
      default: return false;
    }
  }

  build(): TurnPlan | undefined {
    const steps = this.tasks.size ? [...this.tasks.values()] : this.steps;
    if (steps.length || this.description) return { steps, description: this.description };
  }
}
