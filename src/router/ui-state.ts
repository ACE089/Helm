import type { Exchange, Job } from "./ledger";

export interface BatchJobSummary {
  total: number;
  done: number;
  error: number;
  pending: number;
  running: number;
  queued: number;
  stopped: number;
  donePct: number;
  errorPct: number;
  pendingPct: number;
  runningPct: number;
}

export function summarizeBatchJobs(jobs: readonly Pick<Job, "status">[]): BatchJobSummary {
  let done = 0;
  let error = 0;
  let pending = 0;
  let running = 0;
  let queued = 0;
  let stopped = 0;
  for (const job of jobs) {
    switch (job.status) {
      case "done": done += 1; break;
      case "error": error += 1; break;
      case "pending": pending += 1; break;
      case "running": running += 1; break;
      case "queued":
      case "waiting": queued += 1; break;
      case "stopped":
      case "cancelled":
      case "removed": stopped += 1; break;
    }
  }
  const total = jobs.length;
  const pct = (n: number) => (total > 0 ? Math.round((n / total) * 100) : 0);
  return {
    total,
    done,
    error,
    pending,
    running,
    queued,
    stopped,
    donePct: pct(done),
    errorPct: pct(error),
    pendingPct: pct(pending),
    runningPct: pct(running),
  };
}

export function isAllStoppedBatch(summary: BatchJobSummary): boolean {
  return (
    summary.total > 1 &&
    summary.done === 0 &&
    summary.pending === 0 &&
    summary.error === 0 &&
    summary.running === 0 &&
    summary.queued === 0 &&
    summary.stopped > 0
  );
}

export interface CollapsedRouterSignal {
  tone: "pending" | "running" | "proposal" | "error" | null;
  pulse: boolean;
  labelKey?: "待处理" | "运行中" | "排队中" | "确认发送" | "异常";
}

export function summarizeCollapsedRouter(input: {
  busy?: string;
  entries: readonly Pick<Exchange, "error" | "proposals" | "jobs">[];
}): CollapsedRouterSignal {
  let hasPending = false;
  let hasRunning = false;
  let hasQueued = false;
  for (const entry of input.entries) {
    for (const job of entry.jobs) {
      if (job.status === "pending") hasPending = true;
      else if (job.status === "running") hasRunning = true;
      else if (job.status === "queued" || job.status === "waiting") hasQueued = true;
    }
  }
  if (hasPending) return { tone: "pending", pulse: true, labelKey: "待处理" };
  if (input.busy || hasRunning) return { tone: "running", pulse: true, labelKey: "运行中" };
  if (hasQueued) return { tone: "running", pulse: false, labelKey: "排队中" };
  const latest = input.entries.at(-1);
  if (latest?.proposals?.length) return { tone: "proposal", pulse: false, labelKey: "确认发送" };
  if (latest?.error || latest?.jobs.some((j) => j.status === "error")) {
    return { tone: "error", pulse: false, labelKey: "异常" };
  }
  return { tone: null, pulse: false };
}
