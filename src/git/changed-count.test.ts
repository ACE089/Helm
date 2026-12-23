import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceGitSnapshot } from "../bridge/types";

const harness = vi.hoisted(() => ({
  effects: [] as Array<() => void | (() => void)>,
  updates: [] as unknown[],
  count: vi.fn(),
  slots: [] as Array<{
    value?: unknown;
    ref?: { current: unknown };
    deps?: unknown[];
    cleanup?: () => void;
  }>,
  cursor: 0,
}));
vi.mock("react", () => ({
  useEffect: (effect: () => void | (() => void), deps: unknown[]) => {
    const index = harness.cursor++;
    const slot = harness.slots[index] ??= {};
    if (slot.deps && deps.every((value, i) => Object.is(value, slot.deps![i]))) return;
    slot.deps = deps;
    harness.effects.push(() => {
      slot.cleanup?.();
      slot.cleanup = effect() || undefined;
    });
  },
  useState: (initial: unknown) => {
    const index = harness.cursor++;
    const slot = harness.slots[index] ??= { value: initial };
    return [slot.value, (value: unknown) => {
      slot.value = value;
      harness.updates.push(value);
    }];
  },
  useRef: (initial: unknown) => {
    const index = harness.cursor++;
    const slot = harness.slots[index] ??= {};
    return slot.ref ??= { current: initial };
  },
}));
vi.mock("../bridge", () => ({ bridge: { gitChangedCount: harness.count } }));

let cleanups: Array<() => void>;
let doc: EventTarget & { hidden: boolean };
let win: EventTarget;
async function mount(cwd: string, status = "idle") {
  const { useGitChangedCount } = await import("./changed-count");
  const slots: typeof harness.slots = [];
  const render = (nextCwd: string, nextStatus: string) => {
    harness.slots = slots;
    harness.cursor = 0;
    const count = useGitChangedCount(nextCwd, nextStatus);
    for (const effect of harness.effects.splice(0)) effect();
    return count;
  };
  cleanups.push(() => {
    for (const slot of slots) slot.cleanup?.();
  });
  render(cwd, status);
  return render;
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(0);
  harness.count.mockReset().mockResolvedValue(3);
  harness.effects = [];
  harness.updates = [];
  cleanups = [];
  doc = Object.assign(new EventTarget(), { hidden: false });
  win = Object.assign(new EventTarget(), {
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  });
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", win);
});
afterEach(() => {
  for (const cleanup of cleanups) cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Git changed count polling", () => {
  it("samples two consumers of one workspace for sixty visible seconds", async () => {
    await mount("/path/to/workspace");
    await mount("/path/to/workspace");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.count).toHaveBeenCalledTimes(5);
  });

  it("keeps fifteen-second starts when each count takes one hundred milliseconds", async () => {
    const starts: number[] = [];
    harness.count.mockImplementation(() => {
      starts.push(Date.now());
      return new Promise<number>((resolve) => setTimeout(() => resolve(3), 100));
    });
    await mount("/path/to/workspace");
    await mount("/path/to/workspace");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(starts).toEqual([0, 15_000, 30_000, 45_000, 60_000]);
  });

  it("does not start a periodic count while the focus snapshot is pending", async () => {
    const { registerGitChangedCountRefresh } = await import("./changed-count");
    let finish!: () => void;
    const snapshot = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    cleanups.push(registerGitChangedCountRefresh("/path/to/workspace", snapshot));
    await mount("/path/to/workspace");
    win.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(harness.count).not.toHaveBeenCalled();
    finish();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(harness.count).toHaveBeenCalledTimes(1);
  });

  it("waits for an existing count before starting the focus snapshot", async () => {
    let finish!: (count: number) => void;
    harness.count.mockImplementation(() => new Promise<number>((resolve) => { finish = resolve; }));
    await mount("/path/to/workspace");
    await vi.advanceTimersByTimeAsync(0);
    const { registerGitChangedCountRefresh } = await import("./changed-count");
    const snapshot = vi.fn().mockResolvedValue(undefined);
    cleanups.push(registerGitChangedCountRefresh("/path/to/workspace", snapshot));
    win.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    expect(snapshot).not.toHaveBeenCalled();
    finish(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(harness.count).toHaveBeenCalledTimes(1);
  });

  it("refreshes at turn completion without polling again for starting or running", async () => {
    const cwd = "/path/to/workspace";
    const render = await mount(cwd);
    await vi.advanceTimersByTimeAsync(0);
    harness.count.mockClear();
    render(cwd, "starting");
    render(cwd, "running");
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.count).not.toHaveBeenCalled();
    render(cwd, "idle");
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.count).toHaveBeenCalledExactlyOnceWith(cwd);
  });

  it("queues a turn-completion refresh instead of dropping it when a poll is already in flight", async () => {
    const cwd = "/path/to/workspace";
    let finish!: (count: number) => void;
    harness.count
      .mockResolvedValueOnce(1)
      .mockImplementationOnce(() => new Promise<number>((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce(4);
    const render = await mount(cwd, "running");
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(harness.count).toHaveBeenCalledTimes(2);
    render(cwd, "idle");
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.count).toHaveBeenCalledTimes(2);
    finish(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(harness.count).toHaveBeenCalledTimes(3);
    expect(harness.updates.at(-1)).toEqual({ cwd, count: 4 });
  });

  it("returns zero immediately after switching workspaces and ignores the old request", async () => {
    let finish!: (count: number) => void;
    harness.count.mockImplementationOnce(() => new Promise<number>((resolve) => { finish = resolve; }));
    const render = await mount("/path/to/first");
    await vi.advanceTimersByTimeAsync(0);
    expect(render("/path/to/second", "idle")).toBe(0);
    await vi.advanceTimersByTimeAsync(0);
    finish(99);
    await Promise.resolve();
    expect(harness.updates).toEqual([{ cwd: "/path/to/second", count: 3 }]);
  });

  it("samples a focus refresh alongside an open Review pane", async () => {
    const snapshot = vi.fn().mockResolvedValue(undefined);
    const { registerGitChangedCountRefresh } = await import("./changed-count");
    cleanups.push(registerGitChangedCountRefresh("/path/to/workspace", snapshot));
    await mount("/path/to/workspace");
    await vi.advanceTimersByTimeAsync(0);
    harness.count.mockClear();
    win.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.count).not.toHaveBeenCalled();
    expect(snapshot).toHaveBeenCalledTimes(1);
  });

  it("coalesces focus and visibility events while Review is refreshing", async () => {
    const { registerGitChangedCountRefresh } = await import("./changed-count");
    let finish!: () => void;
    const snapshot = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    cleanups.push(registerGitChangedCountRefresh("/path/to/workspace", snapshot));
    await mount("/path/to/workspace");
    await vi.advanceTimersByTimeAsync(0);
    win.dispatchEvent(new Event("focus"));
    doc.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    win.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(harness.count).not.toHaveBeenCalled();
    finish();
    await Promise.resolve();
  });

  it("keeps polling unstaged external changes with Review open and no index event", async () => {
    const { publishGitChangedCount, registerGitChangedCountRefresh } = await import("./changed-count");
    const snapshot = vi.fn().mockResolvedValue(undefined);
    cleanups.push(registerGitChangedCountRefresh("/path/to/workspace", snapshot));
    await mount("/path/to/workspace");
    publishGitChangedCount("/path/to/workspace", { repos: [] } as unknown as WorkspaceGitSnapshot);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(harness.count).toHaveBeenCalledExactlyOnceWith("/path/to/workspace");
    expect(harness.updates.at(-1)).toEqual({ cwd: "/path/to/workspace", count: 3 });
    expect(snapshot).not.toHaveBeenCalled();
  });

  it("does not overwrite a newer multi-repository snapshot with a late count", async () => {
    let finish!: (count: number) => void;
    harness.count.mockImplementation(() => new Promise<number>((resolve) => { finish = resolve; }));
    await mount("/path/to/workspace");
    await vi.advanceTimersByTimeAsync(0);
    const { publishGitChangedCount } = await import("./changed-count");
    publishGitChangedCount("/path/to/workspace", {
      repos: [
        { staged: [{ path: "same.ts" }], unstaged: [{ path: "same.ts" }, { path: "new.ts" }] },
        { staged: [], unstaged: [{ path: "same.ts" }] },
      ],
    } as unknown as WorkspaceGitSnapshot);
    finish(9);
    await Promise.resolve();
    expect(harness.updates).toEqual([{ cwd: "/path/to/workspace", count: 3 }]);
  });

  it("isolates workspace publications and stops requests after all consumers leave", async () => {
    await mount("/path/to/first");
    await mount("/path/to/second");
    await vi.advanceTimersByTimeAsync(0);
    harness.updates = [];
    const { publishGitChangedCount } = await import("./changed-count");
    publishGitChangedCount("/path/to/first", { repos: [] } as unknown as WorkspaceGitSnapshot);
    expect(harness.updates).toEqual([{ cwd: "/path/to/first", count: 0 }]);
    for (const cleanup of cleanups.splice(0)) cleanup();
    harness.count.mockClear();
    win.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.count).not.toHaveBeenCalled();
  });

  it("waits for visibility before the initial request and retries failed polls", async () => {
    doc.hidden = true;
    await mount("/path/to/workspace");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(harness.count).not.toHaveBeenCalled();
    harness.count.mockRejectedValueOnce(new Error("status unavailable"));
    doc.hidden = false;
    doc.dispatchEvent(new Event("visibilitychange"));
    win.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.count).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(harness.count).toHaveBeenCalledTimes(2);
    expect(harness.updates.at(-1)).toEqual({ cwd: "/path/to/workspace", count: 3 });
  });

  it("samples separate workspace polling and skips hidden interval ticks", async () => {
    await mount("/path/to/first");
    await mount("/path/to/second");
    await vi.advanceTimersByTimeAsync(30_000);
    doc.hidden = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(harness.count).toHaveBeenCalledTimes(6);
  });
});
