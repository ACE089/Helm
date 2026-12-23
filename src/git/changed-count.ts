import { useEffect, useRef, useState } from "react";
import { bridge } from "../bridge";
import type { WorkspaceGitSnapshot } from "../bridge/types";

type Listener = (count: number) => void;
type Refresh = () => Promise<void>;
type Request = "initial" | "count" | "refresh";
const POLL_MS = 15_000;
type Entry = {
  listeners: Set<Listener>;
  refreshers: Set<Refresh>;
  count: number | null;
  revision: number;
  inFlight: boolean;
  pendingRefresh: boolean;
  refreshing: boolean;
  scheduled?: number;
  request: Request;
  dispose: () => void;
};
const entries = new Map<string, Entry>();

function countSnapshot(snapshot: WorkspaceGitSnapshot): number {
  let total = 0;
  for (const repo of snapshot.repos) {
    const paths = new Set<string>();
    for (const item of repo.staged) paths.add(item.path);
    for (const item of repo.unstaged) paths.add(item.path);
    total += paths.size;
  }
  return total;
}

function publish(entry: Entry, count: number) {
  entry.revision++;
  entry.count = count;
  for (const listener of entry.listeners) listener(count);
}

function getEntry(cwd: string): Entry {
  const existing = entries.get(cwd);
  if (existing) return existing;
  const entry: Entry = {
    listeners: new Set(),
    refreshers: new Set(),
    count: null,
    revision: 0,
    inFlight: false,
    pendingRefresh: false,
    refreshing: false,
    request: "initial",
    dispose: () => {},
  };
  const onVisible = () => {
    if (!document.hidden) schedule(cwd, entry, "refresh");
  };
  const timer = window.setInterval(() => {
    void load(cwd, entry, "count");
  }, POLL_MS);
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
  if (entry.listeners.size || entry.refreshers.size) return;
  entry.dispose();
  entries.delete(cwd);
}

function schedule(cwd: string, entry: Entry, request: Request) {
  if (document.hidden || entries.get(cwd) !== entry) return;
  if (entry.scheduled !== undefined) {
    if (request === "refresh") entry.request = request;
    return;
  }
  entry.request = request;
  // Focus and visibility events, and consumers mounting in the same render, share one request.
  entry.scheduled = window.setTimeout(() => {
    entry.scheduled = undefined;
    void load(cwd, entry, entry.request);
  }, 0);
}

async function load(cwd: string, entry: Entry, request: Request) {
  if (document.hidden || entries.get(cwd) !== entry) return;
  const refresh = entry.refreshers.values().next().value;
  if (request === "initial" && refresh) return; // Review already refreshes on mount.
  if (request === "refresh" && refresh) {
    if (entry.refreshing) return;
    if (entry.inFlight) {
      entry.pendingRefresh = true;
      return;
    }
    entry.refreshing = true;
    try {
      await refresh();
    } catch {
      // Review owns its error display; the lightweight poll still retries.
    } finally {
      entry.refreshing = false;
    }
    return;
  }
  if (!entry.listeners.size || entry.refreshing || entry.pendingRefresh) return;
  if (entry.inFlight) {
    if (request === "refresh") entry.pendingRefresh = true;
    return;
  }
  if (request === "initial" && entry.count !== null) return;
  entry.inFlight = true;
  const revision = entry.revision;
  try {
    const count = await bridge.gitChangedCount(cwd);
    // A newer Review snapshot must win over an older, slower status request.
    if (entries.get(cwd) === entry && entry.revision === revision) publish(entry, count);
  } catch {
    // Keep the last known count; polling retries on the next tick.
  } finally {
    entry.inFlight = false;
    if (entry.pendingRefresh) {
      entry.pendingRefresh = false;
      schedule(cwd, entry, "refresh");
    }
  }
}

/** Same path staged + unstaged counts once, summed across all workspace repositories. */
export function publishGitChangedCount(cwd: string, snapshot: WorkspaceGitSnapshot) {
  const entry = entries.get(cwd);
  if (entry) publish(entry, countSnapshot(snapshot));
}

/** Reuse Review's focus refresh instead of asking for a second git status concurrently. */
export function registerGitChangedCountRefresh(cwd: string, refresh: Refresh): () => void {
  const entry = getEntry(cwd);
  entry.refreshers.add(refresh);
  return () => {
    entry.refreshers.delete(refresh);
    release(cwd, entry);
  };
}

/** One lightweight status poll per workspace, shared by all count consumers. */
export function useGitChangedCount(cwd: string | null | undefined, status?: string): number {
  const [state, setState] = useState<{ cwd: string | null; count: number }>({ cwd: null, count: 0 });

  useEffect(() => {
    if (!cwd) {
      setState({ cwd: null, count: 0 });
      return;
    }
    const entry = getEntry(cwd);
    const listener: Listener = (count) => setState({ cwd, count });
    entry.listeners.add(listener);
    if (entry.count !== null) listener(entry.count);
    schedule(cwd, entry, "initial");
    return () => {
      entry.listeners.delete(listener);
      release(cwd, entry);
    };
  }, [cwd]);

  const previous = useRef({ cwd, status });
  useEffect(() => {
    const before = previous.current;
    previous.current = { cwd, status };
    if (!cwd || before.cwd !== cwd) return;
    const wasRunning = before.status === "running" || before.status === "starting";
    if (!wasRunning || status === "running" || status === "starting") return;
    const entry = entries.get(cwd);
    // An open Review already refreshes at turn completion and publishes its count.
    if (entry && !entry.refreshers.size) schedule(cwd, entry, "refresh");
  }, [cwd, status]);

  return state.cwd === (cwd ?? null) ? state.count : 0;
}
