import { bridge } from "../bridge";
import type { GitBranchInfo, GitCreatePlan } from "../bridge/types";

export function formatGitError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (
    err &&
    typeof err === "object" &&
    "message" in err &&
    typeof (err as { message?: unknown }).message === "string"
  ) {
    return (err as { message: string }).message;
  }
  return String(err);
}

export type BranchRowState = "checking" | "ready" | "creating" | "done" | "error";

export interface CreateBranchRow {
  relPath: string;
  plan: GitCreatePlan;
}

/**
 * Creates one branch across the selected repos. Preflight (prepare) runs for every
 * row before any create: a single prepare failure aborts the whole batch so no repo
 * mutates alone. Creates then proceed per repo with the OID pinned by prepare;
 * a failure is reported but does not stop the rest. Returns true when every
 * selected row ended in "done".
 */
export async function createSelectedBranches(
  cwd: string,
  rows: CreateBranchRow[],
  report: (relPath: string, state: BranchRowState, message?: string) => void,
): Promise<boolean> {
  const prepared: { relPath: string; plan: GitCreatePlan; oid: string }[] = [];
  let allSucceeded = true;

  for (const row of rows) {
    report(row.relPath, "checking");
    try {
      const oid = await bridge.gitPrepareBranch(cwd, row.relPath, row.plan);
      prepared.push({ relPath: row.relPath, plan: row.plan, oid });
      report(row.relPath, "ready");
    } catch (err) {
      allSucceeded = false;
      report(row.relPath, "error", formatGitError(err));
    }
  }
  if (!allSucceeded) return false;

  for (const row of prepared) {
    report(row.relPath, "creating");
    try {
      await bridge.gitCreateBranch(cwd, row.relPath, row.plan, row.oid);
      report(row.relPath, "done");
    } catch (err) {
      allSucceeded = false;
      report(row.relPath, "error", formatGitError(err));
    }
  }
  return allSucceeded;
}

/** Pulling once must never change the branch's publication target. */
export function defaultPullSource(info: GitBranchInfo): string | null {
  if (info.defaultBase && info.remoteBranches.includes(info.defaultBase)) return info.defaultBase;
  if (info.remotes.length !== 1) return null;
  const prefix = `refs/remotes/${info.remotes[0]}/`;
  return ["main", "master"].map((name) => prefix + name)
    .find((ref) => info.remoteBranches.includes(ref)) ?? null;
}

export interface PushSelection {
  remote: string | null;
  target: string;
}

/**
 * Initial push target for a repo: the configured push remote wins, a single
 * configured remote is used implicitly, and an ambiguous remote set asks the
 * user to pick. The target branch follows the upstream on the chosen remote
 * and otherwise falls back to the local branch name.
 */
export function defaultPushSelection(info: GitBranchInfo, branch: string): PushSelection {
  const remote =
    (info.pushRemote && info.remotes.includes(info.pushRemote) ? info.pushRemote : null) ??
    (info.remotes.length === 1 ? info.remotes[0] : null);
  if (!remote) return { remote: null, target: branch };
  const upstream =
    info.upstream?.startsWith(`${remote}/`) ? info.upstream.slice(remote.length + 1) : null;
  return { remote, target: upstream ?? branch };
}

/**
 * Whether a fresh push should set upstream tracking by default: only the
 * first publication of a same-named branch without an existing upstream
 * opts in; renamed targets and any configured upstream keep the current
 * tracking untouched.
 */
export function defaultTrackForTarget(options: {
  targetExists: boolean;
  target: string;
  branch: string;
  upstream: string | null;
}): boolean {
  const { targetExists, target, branch, upstream } = options;
  return !targetExists && target === branch && !upstream;
}
