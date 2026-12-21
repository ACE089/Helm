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

export const COMMON_BASE_BRANCH_NAMES = ["main", "master", "dev", "pre", "develop", "me"] as const;
export const COMMON_PUSH_BRANCH_NAMES = ["pre", "dev", "master", "main", "me", "develop"] as const;

const REMOTE_PREFIX = "refs/remotes/";
const ORIGIN_PREFIX = `${REMOTE_PREFIX}origin/`;
const UNRANKED = Number.POSITIVE_INFINITY;

export function isValidRemoteBranch(ref: string): boolean {
  return ref.startsWith(REMOTE_PREFIX) && !ref.endsWith("/HEAD");
}

export function remoteShortName(ref: string): string {
  const rest = ref.startsWith(REMOTE_PREFIX) ? ref.slice(REMOTE_PREFIX.length) : "";
  const slash = rest.indexOf("/");
  return slash > 0 ? rest.slice(slash + 1) : "";
}

function validRemoteDefaults(info: GitBranchInfo): string[] {
  const valid = new Set(info.remoteBranches.filter(isValidRemoteBranch));
  const candidates = [
    info.defaultBase,
    ...info.defaultBranches.filter((r) => r.startsWith(ORIGIN_PREFIX)),
    ...info.defaultBranches,
  ];
  return [...new Set(candidates.filter((r): r is string => Boolean(r && valid.has(r))))];
}

function commonRemoteRank(ref: string, preferredRemote?: string | null): number {
  const idx = COMMON_BASE_BRANCH_NAMES.indexOf(
    remoteShortName(ref) as (typeof COMMON_BASE_BRANCH_NAMES)[number],
  );
  if (idx < 0) return UNRANKED;
  const remote = ref.slice(REMOTE_PREFIX.length, ref.indexOf("/", REMOTE_PREFIX.length));
  if (remote === "origin") return idx;
  return COMMON_BASE_BRANCH_NAMES.length + idx * 2 + (preferredRemote && remote === preferredRemote ? 0 : 1);
}

function compareRank(a: number, b: number): number {
  return a === b ? 0 : a - b;
}

/** Deduplicates and ranks remote refs: defaults first, common branches (`origin` preferred), then alphabetical. */
export function rankRemoteRefs(
  refs: Iterable<string>,
  defaults: Iterable<string> = [],
  preferredRemote?: string | null,
): string[] {
  const valid = new Set([...refs].filter(isValidRemoteBranch));
  const defaultRank = new Map<string, number>();
  for (const ref of defaults) if (valid.has(ref) && !defaultRank.has(ref)) defaultRank.set(ref, defaultRank.size);
  return [...valid].sort(
    (a, b) =>
      compareRank(defaultRank.get(a) ?? UNRANKED, defaultRank.get(b) ?? UNRANKED) ||
      compareRank(commonRemoteRank(a, preferredRemote), commonRemoteRank(b, preferredRemote)) ||
      a.localeCompare(b),
  );
}

/** Default base: valid `defaultBase` first, then `origin`/other valid `defaultBranches`, then common remotes, else `HEAD`. */
export function defaultNewBranchBase(info: GitBranchInfo): string {
  const defaults = validRemoteDefaults(info);
  if (defaults.length > 0) return defaults[0];
  const preferred = info.pushRemote && info.remotes.includes(info.pushRemote) ? info.pushRemote : null;
  const top = rankRemoteRefs(info.remoteBranches, [], preferred)[0];
  return top && commonRemoteRank(top, preferred) < UNRANKED ? top : "HEAD";
}

export function resolveUnifiedNewBranchBase(
  infos: Record<string, GitBranchInfo>,
  relPaths: string[],
): string | null {
  if (relPaths.length === 0) return null;
  const bases = relPaths.map((p) => (infos[p] ? defaultNewBranchBase(infos[p]) : null));
  return bases[0] && bases.every((b) => b === bases[0]) ? bases[0] : null;
}

export function orderedBaseRefs(
  infos: GitBranchInfo[],
  currentBranch?: string,
  priorityInfos?: GitBranchInfo[],
): string[] {
  const defaults = [...(priorityInfos ?? infos), ...infos].flatMap(validRemoteDefaults);
  const remotes = rankRemoteRefs(infos.flatMap((i) => i.remoteBranches), defaults);
  const curRef = currentBranch && currentBranch !== "HEAD" ? `refs/heads/${currentBranch}` : null;
  const locals = [...new Set(infos.flatMap((i) => i.localBranches))].sort(
    (a, b) => Number(b === curRef) - Number(a === curRef) || a.localeCompare(b),
  );
  return [...remotes, ...locals];
}

export interface PushTargetOption {
  name: string;
  exists: boolean;
  isSameName: boolean;
  isDefault: boolean;
}

export function orderedPushTargets(
  info: GitBranchInfo,
  remote: string,
  branch: string,
  detached = false,
): PushTargetOption[] {
  const prefix = `refs/remotes/${remote}/`;
  const strip = (ref: string | null) =>
    ref && isValidRemoteBranch(ref) && ref.startsWith(prefix) ? ref.slice(prefix.length) : "";
  const existing = new Set(info.remoteBranches.map(strip).filter(Boolean));
  const defaults = new Set(
    [info.defaultBase, ...info.defaultBranches].map(strip).filter((n) => existing.has(n)),
  );
  const out: PushTargetOption[] = [];
  const seen = new Set<string>();
  const add = (name: string, isSameName = false) => {
    if (!name || seen.has(name)) return;
    seen.add(name);
    out.push({ name, exists: existing.has(name), isSameName, isDefault: defaults.has(name) });
  };
  if (branch && branch !== "HEAD" && !detached) add(branch, true);
  for (const name of COMMON_PUSH_BRANCH_NAMES) if (existing.has(name)) add(name);
  for (const name of defaults) add(name);
  for (const name of [...existing].sort((a, b) => a.localeCompare(b))) add(name);
  return out;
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
