import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockBridge } from "./bridge/mock";
import type { Bridge, GuardStatus, HarnessStatus, HarnessUpdateCheck } from "./bridge/types";

const mockBridge = createMockBridge("local");

vi.mock("./bridge", () => ({
  bridge: new Proxy({} as Bridge, {
    get(_target, property) {
      return mockBridge[property as keyof Bridge];
    },
  }),
}));

import { useApp } from "./app-store";
import { DISMISSED_UPDATES_KEY, loadDismissedUpdates, saveDismissedUpdates } from "./settings";

const storage = new Map<string, string>();

const makeGuardStatus = (patch: Partial<GuardStatus> = {}): GuardStatus => ({
  reachable: true,
  gateOpen: true,
  gateCode: "open",
  reason: "独立链式出口与安全租约已验证",
  paused: false,
  exitCountry: "US",
  timezone: "America/Chicago",
  leaseRemainingSec: 90,
  leaseDurationSec: 120,
  guardVersion: "2.1.0",
  claudeBin: "/mock/claude",
  canLaunch: true,
  ...patch,
});

const makeHarnessStatus = (id: string, version: string | null, installed = true): HarnessStatus => ({
  id,
  label: id,
  installed,
  binPath: installed ? `/mock/${id}` : null,
  version,
});

const makeUpdateCheck = (
  id: HarnessUpdateCheck["id"],
  patch: Partial<HarnessUpdateCheck> = {},
): HarnessUpdateCheck => ({
  id,
  name: id,
  installed: true,
  currentVersion: "1.0.0",
  latestVersion: "1.1.0",
  updateAvailable: true,
  releaseUrl: `https://example.com/${id}`,
  error: null,
  ...patch,
});

function installStorageStub() {
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
  });
}

function resetStore(patch: Partial<ReturnType<typeof useApp.getState>> = {}) {
  storage.clear();
  vi.restoreAllMocks();
  installStorageStub();
  useApp.getState().dismissToast();
  useApp.setState({
    guardEnabled: false,
    guard: null,
    cliVersion: null,
    harnessStatuses: {},
    harnessUpdates: {},
    harnessUpdateChecking: false,
    harnessUpdating: {},
    harnessUpdateResults: {},
    harnessChangelogs: {},
    dismissedUpdates: {},
    toast: null,
    ...patch,
  });
}

beforeAll(() => {
  installStorageStub();
  vi.stubGlobal("window", { location: { search: "" }, matchMedia: () => ({ matches: false }) });
  vi.stubGlobal("document", { visibilityState: "hidden", documentElement: { dataset: {} } });
  vi.stubGlobal("navigator", { language: "zh-CN" });
});

afterAll(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  resetStore();
});

describe("dismissed updates persistence", () => {
  it("loads, validates all built-in harnesses, and persists safely", () => {
    expect(loadDismissedUpdates()).toEqual({});

    storage.set(DISMISSED_UPDATES_KEY, "not-json{");
    expect(loadDismissedUpdates()).toEqual({});

    storage.set(DISMISSED_UPDATES_KEY, JSON.stringify(["claude"]));
    expect(loadDismissedUpdates()).toEqual({});

    storage.set(
      DISMISSED_UPDATES_KEY,
      JSON.stringify({
        claude: "2.1.348",
        codex: "0.178.0",
        antigravity: "1.5.31",
        pi: "1.0.1",
        opencode: "1.0.2",
        unknown: "9.9.9",
        "plugin.custom": "1.0.0",
        "plugin.INVALID": "2.0.0",
        empty: "",
      }),
    );
    expect(loadDismissedUpdates()).toEqual({
      claude: "2.1.348",
      codex: "0.178.0",
      antigravity: "1.5.31",
      pi: "1.0.1",
      opencode: "1.0.2",
      "plugin.custom": "1.0.0",
    });

    storage.set(
      DISMISSED_UPDATES_KEY,
      JSON.stringify({ claude: "   ", codex: 123, pi: " 1.2.0 " }),
    );
    expect(loadDismissedUpdates()).toEqual({ pi: "1.2.0" });

    saveDismissedUpdates({
      claude: "2.1.348",
      pi: "1.0.1",
      opencode: "   ",
      ...({ bad: "1.0.0" } as Record<string, string>),
    });
    expect(loadDismissedUpdates()).toEqual({ claude: "2.1.348", pi: "1.0.1" });
  });

  it("handles inaccessible localStorage without throwing", () => {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: () => {
          throw new Error("denied");
        },
        setItem: () => {
          throw new Error("quota");
        },
        removeItem: () => {
          throw new Error("denied");
        },
      },
    });
    expect(loadDismissedUpdates()).toEqual({});
    expect(() => saveDismissedUpdates({ claude: "2.1.348" })).not.toThrow();
  });
});

describe("mock bridge update simulation", () => {
  it("tracks mutable versions and simulates updates and changelogs", async () => {
    vi.useFakeTimers();
    try {
      const localMock = createMockBridge("local");
      expect(await localMock.cliVersion("")).toBe("2.1.346 (Claude Code)");
      expect((await localMock.harnessStatus("codex")).version).toBe("0.174.0");
      expect((await localMock.harnessStatus("antigravity")).version).toBe("1.5.21");

      const checkPromise = localMock.harnessCheckUpdates();
      await vi.advanceTimersByTimeAsync(100);
      const initialChecks = await checkPromise;
      expect(initialChecks.map((item) => [item.id, item.updateAvailable])).toEqual([
        ["claude", true],
        ["codex", true],
        ["antigravity", true],
        ["pi", false],
        ["opencode", false],
        ["kimi", false],
      ]);

      const runPromise = localMock.harnessRunUpdate("claude");
      await vi.advanceTimersByTimeAsync(900);
      const updateResult = await runPromise;
      expect(updateResult).toEqual({
        id: "claude",
        success: true,
        previousVersion: "2.1.346",
        newVersion: "2.1.348",
        message: null,
      });
      expect(await localMock.cliVersion("")).toBe("2.1.348 (Claude Code)");

      const recheckPromise = localMock.harnessCheckUpdates(["claude"]);
      await vi.advanceTimersByTimeAsync(100);
      const [claudeAfter] = await recheckPromise;
      expect(claudeAfter.currentVersion).toBe("2.1.348");
      expect(claudeAfter.updateAvailable).toBe(false);

      const changelogPromise = localMock.harnessChangelog("codex", "0.178.0");
      await vi.advanceTimersByTimeAsync(200);
      const changelog = await changelogPromise;
      expect(changelog.error).toBeNull();
      expect(changelog.notes).toContain("###");
      expect(changelog.notes).toContain("- ");
      expect(changelog.releaseUrl).toContain("https://");
    } finally {
      vi.useRealTimers();
    }
  });

  it("supports no-updates and update-error scenarios via argument or window.location.search", async () => {
    vi.useFakeTimers();
    try {
      const noUpdates = createMockBridge("no-updates");
      const checkPromise = noUpdates.harnessCheckUpdates();
      await vi.advanceTimersByTimeAsync(100);
      const checks = await checkPromise;
      expect(checks.every((item) => !item.updateAvailable && item.currentVersion === item.latestVersion)).toBe(true);

      const updateError = createMockBridge("update-error");
      const agyPromise = updateError.harnessRunUpdate("antigravity");
      await vi.advanceTimersByTimeAsync(900);
      const agyResult = await agyPromise;
      expect(agyResult).toEqual({
        id: "antigravity",
        success: false,
        previousVersion: "1.5.21",
        newVersion: null,
        message: "模拟更新失败：请检查网络或在终端运行 agy update",
      });

      const dynamicMock = createMockBridge("default");
      vi.stubGlobal("window", { location: { search: "?scenario=no-updates" }, matchMedia: () => ({ matches: false }) });
      const dynCheckPromise = dynamicMock.harnessCheckUpdates(["claude"]);
      await vi.advanceTimersByTimeAsync(100);
      const [dynClaude] = await dynCheckPromise;
      expect(dynClaude.updateAvailable).toBe(false);
    } finally {
      vi.stubGlobal("window", { location: { search: "" }, matchMedia: () => ({ matches: false }) });
      vi.useRealTimers();
    }
  });
});

describe("checkHarnessUpdates", () => {
  it("tracks checking state, merges results, and handles manual dismiss clearing and toasts", async () => {
    let releaseCheck: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseCheck = resolve;
    });
    const spy = vi.spyOn(mockBridge, "harnessCheckUpdates").mockImplementation(async () => {
      await gate;
      return [
        makeUpdateCheck("claude", { currentVersion: "2.1.346", latestVersion: "2.1.348", updateAvailable: true }),
        makeUpdateCheck("codex", { currentVersion: "0.178.0", latestVersion: "0.178.0", updateAvailable: false }),
      ];
    });

    useApp.setState({
      dismissedUpdates: { claude: "2.1.348", antigravity: "1.5.31" },
      harnessUpdates: {
        antigravity: makeUpdateCheck("antigravity", { currentVersion: "1.5.21", latestVersion: "1.5.31" }),
      },
    });
    saveDismissedUpdates({ claude: "2.1.348", antigravity: "1.5.31" });

    const pending = useApp.getState().checkHarnessUpdates(["claude", "codex"]);
    expect(useApp.getState().harnessUpdateChecking).toBe(true);
    releaseCheck();
    await pending;
    expect(useApp.getState().harnessUpdateChecking).toBe(false);
    // Silent check keeps dismissed updates and preserves untouched harnesses
    expect(useApp.getState().dismissedUpdates).toEqual({ claude: "2.1.348", antigravity: "1.5.31" });
    expect(useApp.getState().harnessUpdates.antigravity?.latestVersion).toBe("1.5.31");
    expect(useApp.getState().toast).toBeNull();

    // Manual check clears dismissed updates for returned available updates
    spy.mockResolvedValueOnce([
      makeUpdateCheck("claude", { currentVersion: "2.1.346", latestVersion: "2.1.348", updateAvailable: true }),
    ]);
    await useApp.getState().checkHarnessUpdates(["claude"], { manual: true });
    expect(useApp.getState().dismissedUpdates).toEqual({ antigravity: "1.5.31" });
    expect(loadDismissedUpdates()).toEqual({ antigravity: "1.5.31" });
    expect(useApp.getState().toast).toBeNull();

    // Manual check with no updates available shows info toast
    spy.mockResolvedValueOnce([
      makeUpdateCheck("pi", { currentVersion: "1.0.0", latestVersion: "1.0.0", updateAvailable: false }),
    ]);
    await useApp.getState().checkHarnessUpdates(["pi"], { manual: true });
    expect(useApp.getState().toast).toMatchObject({ text: "当前已是最新版本", level: "info" });

    // Manual check with no updates and an error shows warn toast with first error
    spy.mockResolvedValueOnce([
      makeUpdateCheck("claude", { updateAvailable: false, error: "ClaudeGuard 未放行" }),
      makeUpdateCheck("codex", { updateAvailable: false, error: "另一个错误" }),
    ]);
    await useApp.getState().checkHarnessUpdates(["claude", "codex"], { manual: true });
    expect(useApp.getState().toast).toMatchObject({ text: "ClaudeGuard 未放行", level: "warn" });
  });
});

describe("runHarnessUpdate and runAllHarnessUpdates", () => {
  it("updates state, clears dismissed, and refreshes cliVersion on Claude success", async () => {
    useApp.setState({
      guardEnabled: false,
      cliVersion: "2.1.346 (Claude Code)",
      harnessUpdates: {
        claude: makeUpdateCheck("claude", { currentVersion: "2.1.346", latestVersion: "2.1.348", updateAvailable: true }),
      },
      dismissedUpdates: { claude: "2.1.348" },
    });
    saveDismissedUpdates({ claude: "2.1.348" });

    vi.spyOn(mockBridge, "harnessRunUpdate").mockResolvedValueOnce({
      id: "claude",
      success: true,
      previousVersion: "2.1.346",
      newVersion: "2.1.348",
      message: null,
    });
    vi.spyOn(mockBridge, "cliVersion").mockResolvedValueOnce("2.1.348 (Claude Code)");

    const result = await useApp.getState().runHarnessUpdate("claude");
    expect(result.success).toBe(true);
    expect(useApp.getState().harnessUpdating.claude).toBeUndefined();
    expect(useApp.getState().harnessUpdates.claude).toMatchObject({
      currentVersion: "2.1.348",
      updateAvailable: false,
      error: null,
    });
    expect(useApp.getState().dismissedUpdates.claude).toBeUndefined();
    expect(loadDismissedUpdates()).toEqual({});
    expect(useApp.getState().harnessUpdateResults.claude).toEqual(result);
    expect(useApp.getState().cliVersion).toBe("2.1.348 (Claude Code)");
  });

  it("refreshes harnessStatuses for non-Claude harnesses and preserves updateAvailable on failure", async () => {
    useApp.setState({
      harnessUpdates: {
        codex: makeUpdateCheck("codex", { currentVersion: "0.174.0", latestVersion: "0.178.0", updateAvailable: true }),
        antigravity: makeUpdateCheck("antigravity", {
          currentVersion: "1.5.21",
          latestVersion: "1.5.31",
          updateAvailable: true,
        }),
      },
    });

    vi.spyOn(mockBridge, "harnessRunUpdate").mockImplementation(async (id) => {
      if (id === "codex") {
        return {
          id: "codex",
          success: true,
          previousVersion: "0.174.0",
          newVersion: "0.178.0",
          message: null,
        };
      }
      return {
        id: "antigravity",
        success: false,
        previousVersion: "1.5.21",
        newVersion: null,
        message: "模拟更新失败",
      };
    });
    vi.spyOn(mockBridge, "harnessStatus").mockImplementation(async (id) =>
      makeHarnessStatus(id, id === "codex" ? "0.178.0" : "1.5.21"),
    );

    await useApp.getState().runHarnessUpdate("codex");
    expect(useApp.getState().harnessStatuses.codex?.version).toBe("0.178.0");
    expect(useApp.getState().harnessUpdates.codex?.updateAvailable).toBe(false);

    await useApp.getState().runHarnessUpdate("antigravity");
    expect(useApp.getState().harnessUpdates.antigravity?.updateAvailable).toBe(true);
    expect(useApp.getState().harnessUpdateResults.antigravity).toMatchObject({
      success: false,
      message: "模拟更新失败",
    });

    useApp.getState().clearHarnessUpdateResult("antigravity");
    expect(useApp.getState().harnessUpdateResults.antigravity).toBeUndefined();

    // Thrown error during harnessRunUpdate also preserves updateAvailable and records error
    vi.spyOn(mockBridge, "harnessRunUpdate").mockRejectedValueOnce(new Error("网络超时"));
    const thrownResult = await useApp.getState().runHarnessUpdate("antigravity");
    expect(thrownResult).toMatchObject({ id: "antigravity", success: false, message: "网络超时" });
    expect(useApp.getState().harnessUpdates.antigravity?.updateAvailable).toBe(true);
    expect(useApp.getState().harnessUpdateResults.antigravity).toMatchObject({
      success: false,
      message: "网络超时",
    });

    // Guard against duplicate call when harnessUpdating[id] is already true
    const runSpy = vi.spyOn(mockBridge, "harnessRunUpdate");
    runSpy.mockClear();
    useApp.setState({ harnessUpdating: { antigravity: true } });
    const skipped = await useApp.getState().runHarnessUpdate("antigravity");
    expect(skipped.success).toBe(false);
    expect(runSpy).not.toHaveBeenCalled();
  });

  it("runs eligible updates concurrently and guards against duplicate concurrent updates", async () => {
    let releaseClaude: () => void = () => undefined;
    const claudeGate = new Promise<void>((resolve) => {
      releaseClaude = resolve;
    });

    const runSpy = vi.spyOn(mockBridge, "harnessRunUpdate").mockImplementation(async (id) => {
      if (id === "claude") {
        await claudeGate;
        return { id: "claude", success: true, previousVersion: "2.1.346", newVersion: "2.1.348", message: null };
      }
      return { id, success: true, previousVersion: "0.174.0", newVersion: "0.178.0", message: null };
    });
    vi.spyOn(mockBridge, "cliVersion").mockResolvedValue("2.1.348 (Claude Code)");
    vi.spyOn(mockBridge, "harnessStatus").mockImplementation(async (id) => makeHarnessStatus(id, "0.178.0"));

    useApp.setState({
      guardEnabled: false,
      harnessUpdates: {
        claude: makeUpdateCheck("claude", { currentVersion: "2.1.346", latestVersion: "2.1.348", updateAvailable: true }),
        codex: makeUpdateCheck("codex", { currentVersion: "0.174.0", latestVersion: "0.178.0", updateAvailable: true }),
        antigravity: makeUpdateCheck("antigravity", {
          installed: false,
          currentVersion: null,
          latestVersion: "1.5.31",
          updateAvailable: true,
        }),
        pi: makeUpdateCheck("pi", { installed: true, currentVersion: "1.0.0", latestVersion: "1.0.0", updateAvailable: false }),
      },
    });

    const p1 = useApp.getState().runHarnessUpdate("claude");
    const p2 = useApp.getState().runHarnessUpdate("claude");
    expect(useApp.getState().harnessUpdating.claude).toBe(true);

    const allPromise = useApp.getState().runAllHarnessUpdates();
    // Codex should have started immediately without waiting for Claude, while Claude is NOT started a second time
    await vi.waitFor(() =>
      expect(runSpy).toHaveBeenCalledWith("codex", { targetVersion: "0.178.0" }),
    );
    expect(runSpy.mock.calls.filter(([id]) => id === "claude")).toHaveLength(1);
    expect(runSpy).not.toHaveBeenCalledWith("antigravity");
    expect(runSpy).not.toHaveBeenCalledWith("pi");

    releaseClaude();
    const [r1, r2] = await Promise.all([p1, p2, allPromise]);
    expect(r1).toEqual(r2);
    expect(runSpy).toHaveBeenCalledTimes(2);
  });

  it("runs runAllHarnessUpdates targets sequentially and continues after failures", async () => {
    let releaseFirst: () => void = () => undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const started: string[] = [];

    const runSpy = vi.spyOn(mockBridge, "harnessRunUpdate").mockImplementation(async (id) => {
      started.push(id);
      if (id === "claude") {
        await firstGate;
        return { id: "claude", success: false, previousVersion: "2.1.346", newVersion: null, message: "模拟失败" };
      }
      return { id, success: true, previousVersion: "1.5.30", newVersion: "1.5.31", message: null };
    });
    vi.spyOn(mockBridge, "harnessStatus").mockImplementation(async (id) => makeHarnessStatus(id, "1.5.31"));

    useApp.setState({
      guardEnabled: false,
      harnessUpdates: {
        claude: makeUpdateCheck("claude", { currentVersion: "2.1.346", latestVersion: "2.1.348", updateAvailable: true }),
        antigravity: makeUpdateCheck("antigravity", {
          currentVersion: "1.5.30",
          latestVersion: "1.5.31",
          updateAvailable: true,
        }),
      },
    });

    const allPromise = useApp.getState().runAllHarnessUpdates(["claude", "antigravity"]);
    await vi.waitFor(() => expect(started).toEqual(["claude"]));
    // Second target must not start until first finishes
    await Promise.resolve();
    expect(started).toEqual(["claude"]);

    releaseFirst();
    await allPromise;
    expect(started).toEqual(["claude", "antigravity"]);
    expect(runSpy).toHaveBeenCalledTimes(2);
    expect(useApp.getState().harnessUpdateResults.claude?.success).toBe(false);
    expect(useApp.getState().harnessUpdateResults.antigravity?.success).toBe(true);
  });
});

describe("changelogs, dismissHarnessUpdates, and Guard integration", () => {
  it("caches changelogs per version, skips while loading, retries on error, and dismisses updates", async () => {
    let releaseErrorFetch: () => void = () => undefined;
    const errorGate = new Promise<void>((resolve) => {
      releaseErrorFetch = resolve;
    });
    const changelogSpy = vi
      .spyOn(mockBridge, "harnessChangelog")
      .mockImplementationOnce(async () => {
        await errorGate;
        return {
          id: "claude",
          version: "2.1.348",
          notes: null,
          releaseUrl: "https://example.com/claude",
          error: "暂时不可用",
        };
      })
      .mockResolvedValueOnce({
        id: "claude",
        version: "2.1.348",
        notes: "### Notes\n- Item 1",
        releaseUrl: "https://example.com/claude",
        error: null,
      })
      .mockResolvedValueOnce({
        id: "claude",
        version: "2.1.349",
        notes: "### Notes\n- Item 2",
        releaseUrl: "https://example.com/claude",
        error: null,
      });

    // Duplicate call while loading is skipped
    const loadingPromise = useApp.getState().loadHarnessChangelog("claude", "2.1.348");
    expect(useApp.getState().harnessChangelogs.claude?.loading).toBe(true);
    await useApp.getState().loadHarnessChangelog("claude", "2.1.348");
    expect(changelogSpy).toHaveBeenCalledTimes(1);
    releaseErrorFetch();
    await loadingPromise;
    expect(useApp.getState().harnessChangelogs.claude?.data?.error).toBe("暂时不可用");

    // Retries after previous error
    await useApp.getState().loadHarnessChangelog("claude", "2.1.348");
    await useApp.getState().loadHarnessChangelog("claude", "2.1.348");
    expect(changelogSpy).toHaveBeenCalledTimes(2);
    expect(useApp.getState().harnessChangelogs.claude?.data?.notes).toContain("Item 1");

    await useApp.getState().loadHarnessChangelog("claude", "2.1.349");
    expect(changelogSpy).toHaveBeenCalledTimes(3);
    expect(useApp.getState().harnessChangelogs.claude?.data?.version).toBe("2.1.349");

    useApp.setState({
      harnessUpdates: {
        claude: makeUpdateCheck("claude", { latestVersion: "2.1.349" }),
        pi: makeUpdateCheck("pi", { latestVersion: null }),
      },
    });
    useApp.getState().dismissHarnessUpdates(["claude", "pi"]);
    expect(useApp.getState().dismissedUpdates).toEqual({ claude: "2.1.349" });
    expect(loadDismissedUpdates()).toEqual({ claude: "2.1.349" });
  });

  it("triggers silent Claude check via onGuardStatus listener when Guard transitions to ready", async () => {
    let emitGuard: ((status: GuardStatus) => void) | null = null;
    vi.spyOn(mockBridge, "onGuardStatus").mockImplementation(async (cb) => {
      emitGuard = cb;
      return () => {
        emitGuard = null;
      };
    });
    vi.spyOn(mockBridge, "initClaudeMode").mockResolvedValue(true);
    vi.spyOn(mockBridge, "guardStatus").mockResolvedValue(
      makeGuardStatus({ canLaunch: false, gateOpen: false, gateCode: "core_offline" }),
    );
    vi.spyOn(mockBridge, "harnessStatus").mockImplementation(async (id) => makeHarnessStatus(id, "1.0.0", false));
    vi.spyOn(mockBridge, "listSessions").mockResolvedValue([]);
    vi.spyOn(mockBridge, "cliAuthStatus").mockResolvedValue({ loggedIn: true, authMethod: "claude.ai" });
    vi.spyOn(mockBridge, "cliVersion").mockResolvedValue("2.1.346 (Claude Code)");
    const checkSpy = vi.spyOn(mockBridge, "harnessCheckUpdates").mockResolvedValue([
      makeUpdateCheck("claude", { currentVersion: "2.1.346", latestVersion: "2.1.348", updateAvailable: true }),
    ]);

    await useApp.getState().boot();
    expect(checkSpy).not.toHaveBeenCalled();
    expect(emitGuard).not.toBeNull();

    emitGuard!(makeGuardStatus({ canLaunch: true }));
    await vi.waitFor(() => expect(checkSpy).toHaveBeenCalledWith(["claude"]));
    await vi.waitFor(() => expect(useApp.getState().harnessUpdates.claude?.updateAvailable).toBe(true));
  });

  it("silently checks Claude updates when Guard transitions to ready and has not succeeded yet", async () => {
    const checkSpy = vi.spyOn(mockBridge, "harnessCheckUpdates").mockResolvedValue([
      makeUpdateCheck("claude", { currentVersion: "2.1.346", latestVersion: "2.1.348", updateAvailable: true }),
    ]);
    const guardSpy = vi.spyOn(mockBridge, "guardStatus");
    vi.spyOn(mockBridge, "cliAuthStatus").mockResolvedValue({ loggedIn: true, authMethod: "claude.ai" });
    vi.spyOn(mockBridge, "cliVersion").mockResolvedValue("2.1.346 (Claude Code)");

    useApp.setState({ guardEnabled: true, guard: makeGuardStatus({ canLaunch: false }) });

    // Transition false -> true when claude update missing
    guardSpy.mockResolvedValueOnce(makeGuardStatus({ canLaunch: true }));
    await useApp.getState().refreshGuard();
    await vi.waitFor(() => expect(checkSpy).toHaveBeenCalledTimes(1));
    expect(checkSpy).toHaveBeenCalledWith(["claude"]);
    await vi.waitFor(() => expect(useApp.getState().harnessUpdates.claude?.error).toBeNull());

    // Already succeeded and stayed ready -> no extra check
    guardSpy.mockResolvedValueOnce(makeGuardStatus({ canLaunch: true }));
    await useApp.getState().refreshGuard();
    expect(checkSpy).toHaveBeenCalledTimes(1);

    // Transition false -> true again after previous check had an error -> re-checks claude
    useApp.setState({
      guard: makeGuardStatus({ canLaunch: false }),
      harnessUpdates: { claude: makeUpdateCheck("claude", { updateAvailable: false, error: "ClaudeGuard 未放行" }) },
    });
    guardSpy.mockResolvedValueOnce(makeGuardStatus({ canLaunch: true }));
    await useApp.getState().refreshGuard();
    await vi.waitFor(() => expect(checkSpy).toHaveBeenCalledTimes(2));
  });

  it("exposes canFallbackDirect on Claude Guard failure and passes bypassGuard when user confirms direct install", async () => {
    const runSpy = vi
      .spyOn(mockBridge, "harnessRunUpdate")
      .mockResolvedValueOnce({
        id: "claude",
        success: false,
        previousVersion: "2.1.346",
        newVersion: null,
        message: "更新超时（可能受 ClaudeGuard 代理拦截 downloads.claude.ai 影响）",
        canFallbackDirect: true,
      })
      .mockResolvedValueOnce({
        id: "claude",
        success: true,
        previousVersion: "2.1.346",
        newVersion: "2.1.348",
        message: null,
      });
    vi.spyOn(mockBridge, "cliVersion").mockResolvedValue("2.1.348 (Claude Code)");

    useApp.setState({
      guardEnabled: true,
      harnessUpdates: {
        claude: makeUpdateCheck("claude", { currentVersion: "2.1.346", latestVersion: "2.1.348", updateAvailable: true }),
      },
    });

    const first = await useApp.getState().runHarnessUpdate("claude");
    expect(first.success).toBe(false);
    expect(first.canFallbackDirect).toBe(true);
    expect(runSpy).toHaveBeenNthCalledWith(1, "claude", { targetVersion: "2.1.348" });

    const fallback = await useApp.getState().runHarnessUpdate("claude", { bypassGuard: true });
    expect(fallback.success).toBe(true);
    expect(runSpy).toHaveBeenNthCalledWith(2, "claude", {
      targetVersion: "2.1.348",
      bypassGuard: true,
    });
    expect(useApp.getState().harnessUpdates.claude?.updateAvailable).toBe(false);
  });

  it("exposes canRetryWithoutTimeout on slow-network timeout and passes noTimeout on retry", async () => {
    const runSpy = vi
      .spyOn(mockBridge, "harnessRunUpdate")
      .mockResolvedValueOnce({
        id: "claude",
        success: false,
        previousVersion: "2.1.348",
        newVersion: "2.1.348",
        message: "更新超时（超过 10 分钟），检测到网络连通正常，可能是下载较慢导致，可选择不限超时下载",
        canFallbackDirect: true,
        canRetryWithoutTimeout: true,
      })
      .mockResolvedValueOnce({
        id: "claude",
        success: true,
        previousVersion: "2.1.348",
        newVersion: "2.1.351",
        message: null,
      })
      .mockResolvedValueOnce({
        id: "codex",
        success: true,
        previousVersion: "0.174.0",
        newVersion: "0.178.0",
        message: null,
      });
    vi.spyOn(mockBridge, "cliVersion").mockResolvedValue("2.1.351 (Claude Code)");
    vi.spyOn(mockBridge, "harnessStatus").mockResolvedValue(makeHarnessStatus("codex", "0.178.0", true));

    useApp.setState({
      guardEnabled: true,
      harnessUpdates: {
        claude: makeUpdateCheck("claude", { currentVersion: "2.1.348", latestVersion: "2.1.351", updateAvailable: true }),
        codex: makeUpdateCheck("codex", { currentVersion: "0.174.0", latestVersion: "0.178.0", updateAvailable: true }),
      },
    });

    const first = await useApp.getState().runHarnessUpdate("claude");
    expect(first.success).toBe(false);
    expect(first.canRetryWithoutTimeout).toBe(true);

    const retry = await useApp.getState().runHarnessUpdate("claude", { noTimeout: true });
    expect(retry.success).toBe(true);
    expect(runSpy).toHaveBeenNthCalledWith(2, "claude", {
      targetVersion: "2.1.351",
      noTimeout: true,
    });

    const codexRetry = await useApp.getState().runHarnessUpdate("codex", { noTimeout: true });
    expect(codexRetry.success).toBe(true);
    expect(runSpy).toHaveBeenNthCalledWith(3, "codex", {
      targetVersion: "0.178.0",
      noTimeout: true,
    });
  });

  it("supports plugin updates, passes targetVersion, and skips check-only plugins in runAll", async () => {
    const runSpy = vi
      .spyOn(mockBridge, "harnessRunUpdate")
      .mockResolvedValueOnce({
        id: "plugin.auto",
        success: true,
        previousVersion: "1.0.0",
        newVersion: "1.2.0",
        message: null,
      });

    useApp.setState({
      harnessUpdates: {
        "plugin.checkonly": makeUpdateCheck("plugin.checkonly", {
          name: "Check Only",
          currentVersion: "1.0.0",
          latestVersion: "1.5.0",
          updateAvailable: true,
          canUpdate: false,
        }),
        "plugin.auto": makeUpdateCheck("plugin.auto", {
          name: "Auto Plugin",
          currentVersion: "1.0.0",
          latestVersion: "1.2.0",
          updateAvailable: true,
          canUpdate: true,
        }),
      },
    });

    await useApp.getState().runAllHarnessUpdates();
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(runSpy).toHaveBeenCalledWith("plugin.auto", { targetVersion: "1.2.0" });
    expect(useApp.getState().harnessUpdates["plugin.auto"]?.updateAvailable).toBe(false);
    expect(useApp.getState().harnessUpdates["plugin.checkonly"]?.updateAvailable).toBe(true);
  });

  it("clears stale Claude update results when toggling ClaudeGuard", async () => {
    vi.spyOn(mockBridge, "setClaudeGuardEnabled").mockResolvedValue(undefined);
    vi.spyOn(mockBridge, "guardStatus").mockResolvedValue(makeGuardStatus({ canLaunch: true }));
    vi.spyOn(mockBridge, "cliAuthStatus").mockResolvedValue({ loggedIn: true, authMethod: "claude.ai" });
    vi.spyOn(mockBridge, "cliVersion").mockResolvedValue("2.1.348 (Claude Code)");
    vi.spyOn(mockBridge, "harnessCheckUpdates").mockResolvedValue([]);

    useApp.setState({
      guardEnabled: false,
      harnessUpdateResults: {
        claude: {
          id: "claude",
          success: false,
          previousVersion: "2.1.348",
          newVersion: "2.1.348",
          message: "更新超时（超过 10 分钟），检测到网络连通正常，可能是下载较慢导致，可选择不限超时下载",
          canRetryWithoutTimeout: true,
        },
        codex: {
          id: "codex",
          success: false,
          previousVersion: "0.174.0",
          newVersion: null,
          message: "模拟失败",
        },
      },
    });

    await useApp.getState().setGuardEnabled(true);
    expect(useApp.getState().harnessUpdateResults.claude).toBeUndefined();
    expect(useApp.getState().harnessUpdateResults.codex?.message).toBe("模拟失败");
  });
});
