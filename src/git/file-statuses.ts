import { useCallback, useEffect, useState } from "react";
import { bridge } from "../bridge";
import type {
  GitFileStatus,
  WorkspaceGitFileStatuses,
  WorkspaceGitSnapshot,
} from "../bridge/types";

const FILE_STATUS_PRIORITY: Record<GitFileStatus, number> = {
  conflicted: 7,
  added: 6,
  renamed: 5,
  copied: 4,
  modified: 3,
  untracked: 2,
  deleted: 1,
};

const DIR_STATUS_PRIORITY: Record<GitFileStatus, number> = {
  conflicted: 7,
  modified: 6,
  added: 5,
  renamed: 4,
  copied: 3,
  untracked: 2,
  deleted: 1,
};

const STAMP_POLL_MS = 3_000;
const FULL_POLL_MS = 12_000;

const EMPTY_STATUSES: Readonly<Record<string, GitFileStatus>> = Object.freeze({});

interface StatusSnapshot {
  fileStatuses: Readonly<Record<string, GitFileStatus>>;
  dirStatuses: Readonly<Record<string, GitFileStatus>>;
  repoRelPaths: readonly string[];
}

const EMPTY_REPO_REL_PATHS: readonly string[] = Object.freeze([]);

const EMPTY_SNAPSHOT: StatusSnapshot = Object.freeze({
  fileStatuses: EMPTY_STATUSES,
  dirStatuses: EMPTY_STATUSES,
  repoRelPaths: EMPTY_REPO_REL_PATHS,
});

type Listener = (snapshot: StatusSnapshot) => void;
type RequestKind = "initial" | "refresh";

interface Entry {
  listeners: Set<Listener>;
  snapshot: StatusSnapshot;
  hasLoaded: boolean;
  repoStamps: Record<string, string>;
  revision: number;
  inFlight: boolean;
  stampCheckInFlight: boolean;
  pendingRefresh: boolean;
  scheduled?: number;
  request: RequestKind;
  lastFullFetchAt: number;
  dispose: () => void;
}

const entries = new Map<string, Entry>();

export function normalizeWorkspaceRelPath(path: string): string {
  let normalized = path.replace(/\\/g, "/");
  while (normalized.startsWith("./") || normalized.startsWith("/")) {
    normalized = normalized.startsWith("./") ? normalized.slice(2) : normalized.slice(1);
  }
  while (normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  return normalized === "." ? "" : normalized;
}

export function mergeGitFileStatus(
  a: GitFileStatus | undefined,
  b: GitFileStatus,
): GitFileStatus {
  if (!a) return b;
  return FILE_STATUS_PRIORITY[b] > FILE_STATUS_PRIORITY[a] ? b : a;
}

export function extractFileStatusesFromSnapshot(
  snapshot: WorkspaceGitSnapshot,
): WorkspaceGitFileStatuses {
  const files: Record<string, GitFileStatus> = {};
  const repoStamps: Record<string, string> = {};
  for (const repo of snapshot.repos) {
    if (repo.indexStamp !== undefined) {
      repoStamps[repo.relPath] = repo.indexStamp;
    }
    for (const item of repo.staged) {
      const key = normalizeWorkspaceRelPath(item.workspaceRelPath);
      if (!key) continue;
      files[key] = mergeGitFileStatus(files[key], item.status);
    }
    for (const item of repo.unstaged) {
      const key = normalizeWorkspaceRelPath(item.workspaceRelPath);
      if (!key) continue;
      files[key] = mergeGitFileStatus(files[key], item.status);
    }
  }
  return { files, repoStamps };
}

export function computeDirGitStatuses(
  files: Readonly<Record<string, GitFileStatus>>,
): Record<string, GitFileStatus> {
  const dirs: Record<string, GitFileStatus> = {};
  for (const [rawPath, status] of Object.entries(files)) {
    const path = normalizeWorkspaceRelPath(rawPath);
    if (!path) continue;
    const priority = DIR_STATUS_PRIORITY[status];
    let slash = path.lastIndexOf("/");
    while (slash > 0) {
      const dir = path.slice(0, slash);
      const prev = dirs[dir];
      if (!prev || priority > DIR_STATUS_PRIORITY[prev]) {
        dirs[dir] = status;
      }
      slash = dir.lastIndexOf("/");
    }
  }
  return dirs;
}

function normalizeFileStatusMap(
  raw: Readonly<Record<string, GitFileStatus>>,
): Record<string, GitFileStatus> {
  const normalized: Record<string, GitFileStatus> = {};
  for (const [rawPath, status] of Object.entries(raw)) {
    const key = normalizeWorkspaceRelPath(rawPath);
    if (!key) continue;
    normalized[key] = mergeGitFileStatus(normalized[key], status);
  }
  return normalized;
}

function isSameStatusMap(
  a: Readonly<Record<string, GitFileStatus>>,
  b: Readonly<Record<string, GitFileStatus>>,
): boolean {
  if (a === b) return true;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

function applyResult(
  entry: Entry,
  files: Record<string, GitFileStatus>,
  repoStamps: Record<string, string>,
  hasStamps: boolean,
  fetchedAt: number,
) {
  entry.revision++;
  entry.hasLoaded = true;
  entry.lastFullFetchAt = fetchedAt;
  if (hasStamps) {
    entry.repoStamps = repoStamps;
  }
  const nextRepoRelPaths = Object.keys(entry.repoStamps);
  const sameRepos =
    nextRepoRelPaths.length === entry.snapshot.repoRelPaths.length &&
    nextRepoRelPaths.every((r, i) => r === entry.snapshot.repoRelPaths[i]);
  if (isSameStatusMap(entry.snapshot.fileStatuses, files) && sameRepos) {
    return;
  }
  entry.snapshot = {
    fileStatuses: files,
    dirStatuses: computeDirGitStatuses(files),
    repoRelPaths: nextRepoRelPaths,
  };
  for (const listener of entry.listeners) {
    listener(entry.snapshot);
  }
}

async function queryWorkspaceFileStatuses(cwd: string): Promise<{
  files: Record<string, GitFileStatus>;
  repoStamps: Record<string, string>;
  hasStamps: boolean;
}> {
  if (bridge.gitWorkspaceFileStatuses) {
    const result = await bridge.gitWorkspaceFileStatuses(cwd);
    return {
      files: normalizeFileStatusMap(result.files),
      repoStamps: result.repoStamps ?? {},
      hasStamps: true,
    };
  }
  const snapshot = await bridge.gitWorkspaceSnapshot(cwd);
  const extracted = extractFileStatusesFromSnapshot(snapshot);
  return {
    files: extracted.files,
    repoStamps: extracted.repoStamps,
    hasStamps:
      snapshot.repos.length === 0 || Object.keys(extracted.repoStamps).length > 0,
  };
}

function getEntry(cwd: string): Entry {
  const existing = entries.get(cwd);
  if (existing) return existing;

  const entry: Entry = {
    listeners: new Set(),
    snapshot: EMPTY_SNAPSHOT,
    hasLoaded: false,
    repoStamps: {},
    revision: 0,
    inFlight: false,
    stampCheckInFlight: false,
    pendingRefresh: false,
    request: "initial",
    lastFullFetchAt: 0,
    dispose: () => {},
  };

  const onVisible = () => {
    if (!document.hidden) schedule(cwd, entry, "refresh");
  };
  const timer = window.setInterval(() => {
    void pollTick(cwd, entry);
  }, STAMP_POLL_MS);
  window.addEventListener("focus", onVisible);
  document.addEventListener("visibilitychange", onVisible);

  entry.dispose = () => {
    window.clearInterval(timer);
    if (entry.scheduled !== undefined) window.clearTimeout(entry.scheduled);
    window.removeEventListener("focus", onVisible);
    document.removeEventListener("visibilitychange", onVisible);
  };

  entries.set(cwd, entry);
  return entry;
}

function release(cwd: string, entry: Entry) {
  if (entry.listeners.size > 0) return;
  entry.dispose();
  if (entries.get(cwd) === entry) {
    entries.delete(cwd);
  }
}

function schedule(cwd: string, entry: Entry, request: RequestKind) {
  if (document.hidden || entries.get(cwd) !== entry) return;
  if (entry.scheduled !== undefined) {
    if (request === "refresh") entry.request = "refresh";
    return;
  }
  entry.request = request;
  entry.scheduled = window.setTimeout(() => {
    entry.scheduled = undefined;
    void load(cwd, entry, entry.request);
  }, 0);
}

async function pollTick(cwd: string, entry: Entry) {
  if (document.hidden || entries.get(cwd) !== entry || !entry.listeners.size) return;
  if (entry.inFlight) return;

  if (!entry.hasLoaded || Date.now() - entry.lastFullFetchAt >= FULL_POLL_MS) {
    void load(cwd, entry, "refresh");
    return;
  }

  const repoRelPaths = Object.keys(entry.repoStamps);
  if (!repoRelPaths.length || !bridge.gitIndexStamps || entry.stampCheckInFlight) {
    return;
  }

  entry.stampCheckInFlight = true;
  const revision = entry.revision;
  try {
    const stamps = await bridge.gitIndexStamps(cwd, repoRelPaths);
    if (
      entries.get(cwd) !== entry ||
      entry.revision !== revision ||
      document.hidden ||
      !entry.listeners.size
    ) {
      return;
    }
    const changed =
      stamps.length !== repoRelPaths.length ||
      repoRelPaths.some((rel, idx) => stamps[idx] !== entry.repoStamps[rel]);
    if (changed) {
      void load(cwd, entry, "refresh");
    }
  } catch {
    if (entries.get(cwd) === entry && !document.hidden && entry.listeners.size) {
      void load(cwd, entry, "refresh");
    }
  } finally {
    entry.stampCheckInFlight = false;
  }
}

async function load(cwd: string, entry: Entry, request: RequestKind) {
  if (document.hidden || entries.get(cwd) !== entry || !entry.listeners.size) return;
  if (request === "initial" && entry.hasLoaded) return;
  if (entry.inFlight) {
    if (request === "refresh") entry.pendingRefresh = true;
    return;
  }

  entry.inFlight = true;
  const revision = entry.revision;
  const startedAt = Date.now();
  try {
    const result = await queryWorkspaceFileStatuses(cwd);
    // A newer Review snapshot must win over an older, slower status request.
    if (entries.get(cwd) === entry && entry.revision === revision) {
      applyResult(entry, result.files, result.repoStamps, result.hasStamps, startedAt);
    }
  } catch {
    // Keep the last known statuses; polling retries on the next tick.
  } finally {
    entry.inFlight = false;
    if (entry.pendingRefresh) {
      entry.pendingRefresh = false;
      schedule(cwd, entry, "refresh");
    }
  }
}

/** Reuses a Review snapshot so FilesPane updates immediately with zero extra git subprocesses. */
export function publishGitFileStatusesFromSnapshot(
  cwd: string,
  snapshot: WorkspaceGitSnapshot,
): void {
  const entry = entries.get(cwd);
  if (!entry) return;
  const extracted = extractFileStatusesFromSnapshot(snapshot);
  const hasStamps =
    snapshot.repos.length === 0 || Object.keys(extracted.repoStamps).length > 0;
  applyResult(entry, extracted.files, extracted.repoStamps, hasStamps, Date.now());
}

/** Triggers a coalesced refresh for active consumers of `cwd`. */
export function invalidateWorkspaceGitFileStatuses(cwd: string): void {
  const entry = entries.get(cwd);
  if (!entry || !entry.listeners.size) return;
  schedule(cwd, entry, "refresh");
}

/** Shared per-workspace Git file and ancestor-directory statuses with automatic cleanup. */
export function useWorkspaceGitFileStatuses(
  cwd: string | null | undefined,
  opts?: { active?: boolean },
): {
  fileStatuses: Readonly<Record<string, GitFileStatus>>;
  dirStatuses: Readonly<Record<string, GitFileStatus>>;
  repoRelPaths: readonly string[];
  refresh: () => void;
} {
  const active = opts?.active ?? true;
  const [state, setState] = useState<{ cwd: string | null; snapshot: StatusSnapshot }>({
    cwd: null,
    snapshot: EMPTY_SNAPSHOT,
  });

  useEffect(() => {
    if (!cwd || !active) return;
    const entry = getEntry(cwd);
    const listener: Listener = (snapshot) => setState({ cwd, snapshot });
    entry.listeners.add(listener);
    if (entry.hasLoaded) {
      listener(entry.snapshot);
    }
    schedule(cwd, entry, "initial");
    return () => {
      entry.listeners.delete(listener);
      release(cwd, entry);
    };
  }, [cwd, active]);

  const refresh = useCallback(() => {
    if (cwd) invalidateWorkspaceGitFileStatuses(cwd);
  }, [cwd]);

  const snapshot = cwd && state.cwd === cwd ? state.snapshot : EMPTY_SNAPSHOT;
  return {
    fileStatuses: snapshot.fileStatuses,
    dirStatuses: snapshot.dirStatuses,
    repoRelPaths: snapshot.repoRelPaths,
    refresh,
  };
}
