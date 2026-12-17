import { useEffect, useState } from "react";
import { bridge } from "../bridge";
import type { WorkspaceGitSnapshot } from "../bridge/types";

type Listener = (cwd: string, count: number) => void;
const listeners = new Set<Listener>();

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

/** Called by the Git pane after a successful snapshot refresh: same path staged +
 * unstaged counts once, summed across the whole workspace. */
export function publishGitChangedCount(cwd: string, snapshot: WorkspaceGitSnapshot) {
  const count = countSnapshot(snapshot);
  for (const listener of listeners) listener(cwd, count);
}

/** Live count of changed files across the workspace: a `git status` poll plus
 * instant updates published by the Git pane's own refreshes. The count is bound
 * to the current cwd so a tab never shows another workspace's number. */
export function useGitChangedCount(cwd: string | null | undefined, status?: string): number {
  const [state, setState] = useState<{ cwd: string | null; count: number }>({
    cwd: null,
    count: 0,
  });

  useEffect(() => {
    if (!cwd) {
      setState({ cwd: null, count: 0 });
      return;
    }
    let stopped = false;
    let inFlight = false;
    const load = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const next = await bridge.gitChangedCount(cwd);
        if (!stopped) setState({ cwd, count: next });
      } catch {
        // Keep the last known count; polling retries on the next tick.
      } finally {
        inFlight = false;
      }
    };
    const listener: Listener = (eventCwd, next) => {
      if (!stopped && eventCwd === cwd) setState({ cwd, count: next });
    };
    const onVisible = () => {
      if (!document.hidden) void load();
    };
    listeners.add(listener);
    void load();
    const timer = window.setInterval(onVisible, 15_000);
    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      listeners.delete(listener);
      window.clearInterval(timer);
      window.removeEventListener("focus", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [cwd, status]);

  return state.cwd === (cwd ?? null) ? state.count : 0;
}
