import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockBridge } from "./bridge/mock";
import type { Bridge, GuardStatus, HarnessStatus } from "./bridge/types";

const mockBridge = createMockBridge("local");

vi.mock("./bridge", () => ({
  bridge: new Proxy({} as Bridge, {
    get(_target, property) {
      return mockBridge[property as keyof Bridge];
    },
  }),
}));

import {
  acpMissingReason,
  canLaunchTab,
  claudeUnavailableAction,
  claudeUnavailableReason,
  tabUnavailableReason,
  useApp,
} from "./app-store";
import { savedRecentHarness } from "./settings";

const storage = new Map<string, string>();
let baseWelcome = useApp.getState().welcomeTab;

const harnessStatus = (id: string, installed: boolean): HarnessStatus => ({
  id, label: id, installed, binPath: installed ? `/mock/${id}` : null, version: installed ? "1.0.0" : null,
});

function mockEnvironment(installed: { claude?: boolean; codex?: boolean; antigravity?: boolean }) {
  vi.spyOn(mockBridge, "harnessStatus").mockImplementation(async (id) =>
    harnessStatus(id, Boolean(installed[id as "codex" | "antigravity"])));
  vi.spyOn(mockBridge, "localClaudeBin").mockResolvedValue(installed.claude ? "/mock/claude" : null);
}

function resetStore(patch: Partial<ReturnType<typeof useApp.getState>> = {}) {
  storage.clear();
  vi.restoreAllMocks();
  useApp.setState({
    needsHarnessChoice: true,
    detectingHarnesses: false,
    activeTabId: null,
    harnessStatuses: {},
    guardEnabled: false,
    guard: null,
    localClaudeBin: undefined,
    authLoggedIn: null,
    authMethod: null,
    provider: null,
    lastInit: null,
    initModelCache: {},
    tabs: {},
    settings: { ...useApp.getState().settings, defaultHarness: "recent" },
    welcomeTab: { ...baseWelcome },
    ...patch,
  });
}

const guardStatus = (patch: Partial<GuardStatus> = {}): GuardStatus => ({
  reachable: true, gateOpen: true, gateCode: "open", reason: "独立链式出口与安全租约已验证", paused: false,
  exitCountry: "US", timezone: "America/Chicago", leaseRemainingSec: 90, leaseDurationSec: 120,
  guardVersion: "2.1.0", claudeBin: "/mock/claude", canLaunch: true, ...patch,
});

beforeAll(() => {
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal("window", { location: { search: "" }, matchMedia: () => ({ matches: false }) });
  vi.stubGlobal("document", { visibilityState: "hidden", documentElement: { dataset: {} } });
  vi.stubGlobal("navigator", { language: "zh-CN" });
  baseWelcome = { ...useApp.getState().welcomeTab, harness: "claude" };
});

afterAll(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => resetStore());

describe("first-run harness detection", () => {
  it("selects and saves the only installed harness after boot, without waiting for ACP", async () => {
    mockEnvironment({ codex: true });
    await useApp.getState().boot();
    await vi.waitFor(() => expect(useApp.getState().welcomeTab.harness).toBe("codex"));
    expect(savedRecentHarness()).toBe("codex");
    expect(useApp.getState().needsHarnessChoice).toBe(false);
    expect(useApp.getState().booted).toBe(true);
  });

  it.each([
    ["claude", { claude: true }],
    ["codex", { codex: true }],
    ["antigravity", { antigravity: true }],
  ] as const)("rescan picks the sole installed harness %s and persists it", async (id, installed) => {
    mockEnvironment(installed);
    await useApp.getState().refreshEnvironments();
    expect(useApp.getState().welcomeTab.harness).toBe(id);
    expect(useApp.getState().welcomeTab.chat.harness).toBe(id);
    expect(savedRecentHarness()).toBe(id);
    expect(useApp.getState().needsHarnessChoice).toBe(false);
    expect(useApp.getState().detectingHarnesses).toBe(false);
  });

  it("keeps the choice open when nothing is installed", async () => {
    mockEnvironment({});
    await useApp.getState().refreshEnvironments();
    expect(useApp.getState().welcomeTab.harness).toBe("claude");
    expect(savedRecentHarness()).toBeNull();
    expect(useApp.getState().needsHarnessChoice).toBe(true);
  });

  it("tentatively prefers Codex then Antigravity without saving when Claude is missing", async () => {
    mockEnvironment({ codex: true, antigravity: true });
    await useApp.getState().refreshEnvironments();
    expect(useApp.getState().welcomeTab.harness).toBe("codex");
    expect(useApp.getState().welcomeTab.chat.harness).toBe("codex");
    expect(savedRecentHarness()).toBeNull();
    expect(useApp.getState().needsHarnessChoice).toBe(true);

    resetStore();
    mockEnvironment({ antigravity: true, codex: false });
    await useApp.getState().refreshEnvironments();
    expect(useApp.getState().welcomeTab.harness).toBe("antigravity");
  });

  it("leaves Claude selected when several harnesses including Claude are installed", async () => {
    mockEnvironment({ claude: true, codex: true, antigravity: true });
    await useApp.getState().refreshEnvironments();
    expect(useApp.getState().welcomeTab.harness).toBe("claude");
    expect(savedRecentHarness()).toBeNull();
    expect(useApp.getState().needsHarnessChoice).toBe(true);
  });

  it("never overrides a saved preference or an explicit default harness", async () => {
    mockEnvironment({ codex: true });
    resetStore({ needsHarnessChoice: false });
    await useApp.getState().refreshEnvironments();
    expect(useApp.getState().welcomeTab.harness).toBe("claude");

    resetStore({ settings: { ...useApp.getState().settings, defaultHarness: "claude" } });
    mockEnvironment({ codex: true });
    await useApp.getState().refreshEnvironments();
    expect(useApp.getState().welcomeTab.harness).toBe("claude");
  });

  it("does not select after the user chose a harness, typed a draft or opened a chat", async () => {
    mockEnvironment({ codex: true });
    useApp.getState().setHarness("claude");
    expect(savedRecentHarness()).toBe("claude");
    await useApp.getState().refreshEnvironments();
    expect(useApp.getState().welcomeTab.harness).toBe("claude");

    resetStore({ welcomeTab: { ...baseWelcome, draft: "已经开始输入" } });
    mockEnvironment({ codex: true });
    await useApp.getState().refreshEnvironments();
    expect(useApp.getState().welcomeTab.harness).toBe("claude");

    resetStore({ welcomeTab: { ...baseWelcome, segments: [{ kind: "text", text: "x" }] as never } });
    mockEnvironment({ codex: true });
    await useApp.getState().refreshEnvironments();
    expect(useApp.getState().welcomeTab.harness).toBe("claude");

    resetStore({ activeTabId: "existing" });
    mockEnvironment({ codex: true });
    await useApp.getState().refreshEnvironments();
    expect(useApp.getState().welcomeTab.harness).toBe("claude");
  });

  it("drops a delayed result when the user interacts while detection is running", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(mockBridge, "harnessStatus").mockImplementation(async (id) => {
      await gate;
      return harnessStatus(id, id === "codex");
    });
    vi.spyOn(mockBridge, "localClaudeBin").mockResolvedValue(null);
    const pending = useApp.getState().refreshEnvironments();
    expect(useApp.getState().detectingHarnesses).toBe(true);
    useApp.setState((state) => ({ welcomeTab: { ...state.welcomeTab, draft: "稍等" } }));
    release();
    await pending;
    expect(useApp.getState().welcomeTab.harness).toBe("claude");
    expect(savedRecentHarness()).toBeNull();
    expect(useApp.getState().detectingHarnesses).toBe(false);
  });

  it("does not decide on a failed probe and succeeds on the next rescan", async () => {
    vi.spyOn(mockBridge, "localClaudeBin").mockResolvedValue(null);
    const probe = vi.spyOn(mockBridge, "harnessStatus").mockImplementation(async (id) => {
      if (id === "antigravity") throw new Error("probe failed");
      return harnessStatus(id, true);
    });
    await useApp.getState().refreshEnvironments();
    expect(useApp.getState().welcomeTab.harness).toBe("claude");
    expect(savedRecentHarness()).toBeNull();

    probe.mockImplementation(async (id) => harnessStatus(id, id === "codex"));
    await useApp.getState().refreshEnvironments();
    expect(useApp.getState().welcomeTab.harness).toBe("codex");
  });

  it("treats protected mode as a configured Claude and only probes Guard there", async () => {
    mockEnvironment({ codex: true });
    const guard = vi.spyOn(mockBridge, "guardStatus").mockResolvedValue(guardStatus({ reachable: false, gateOpen: false, canLaunch: false, gateCode: "guard_not_running" }));
    const local = vi.spyOn(mockBridge, "localClaudeBin");
    useApp.setState({ guardEnabled: true });
    await useApp.getState().refreshEnvironments();
    expect(guard).toHaveBeenCalledTimes(1);
    expect(local).not.toHaveBeenCalled();
    expect(useApp.getState().welcomeTab.harness).toBe("claude");
    expect(savedRecentHarness()).toBeNull();
  });

  it("makes no Guard request in local mode or while the mode is unknown", async () => {
    mockEnvironment({ claude: true });
    const guard = vi.spyOn(mockBridge, "guardStatus");
    await useApp.getState().refreshEnvironments();
    useApp.setState({ guardEnabled: null });
    await useApp.getState().refreshEnvironments();
    expect(guard).not.toHaveBeenCalled();
  });
});

describe("unavailable reasons and launch checks", () => {
  it("blocks only ACP tabs whose own CLI is known to be missing", () => {
    const state = useApp.getState();
    const codexTab = { ...state.welcomeTab, harness: "codex" as const };
    const withMissing = { ...state, harnessStatuses: { codex: harnessStatus("codex", false), antigravity: harnessStatus("antigravity", true) } };
    expect(acpMissingReason(withMissing, "codex")).toContain("codex");
    expect(acpMissingReason(withMissing, "antigravity")).toBeNull();
    expect(canLaunchTab(withMissing, codexTab)).toBe(false);
    expect(tabUnavailableReason(withMissing, codexTab)).toContain("重新检测");
    expect(tabUnavailableReason(withMissing, codexTab)).not.toContain("Claude");
    expect(canLaunchTab({ ...state, harnessStatuses: {} }, codexTab)).toBe(true);
    const agyTab = { ...state.welcomeTab, harness: "antigravity" as const };
    expect(tabUnavailableReason({ ...state, harnessStatuses: { antigravity: harnessStatus("antigravity", false) } }, agyTab)).toContain("agy");
  });

  it("explains each protected-mode state without calling an open gate closed", () => {
    const base = { ...useApp.getState(), guardEnabled: true, switchingGuard: false };
    const reason = (guard: GuardStatus | null) => claudeUnavailableReason({ ...base, guard });
    expect(reason(null)).toContain("正在检查");
    expect(reason(guardStatus({ gateCode: "cli_missing", reason: "x", canLaunch: false }))).toContain("claude");
    expect(reason(guardStatus({ gateCode: "proxy_incomplete", canLaunch: false }))).toContain("代理环境");
    expect(reason(guardStatus({ gateCode: "manual_paused", canLaunch: false, paused: true }))).toContain("暂停");
    expect(reason(guardStatus({ gateOpen: false, gateCode: "exit_not_selected", canLaunch: false }))).toContain("选择出口节点");
    expect(reason(guardStatus({ gateOpen: false, gateCode: "setup_required", canLaunch: false }))).toContain("出口设置");
    expect(reason(guardStatus({ gateOpen: false, gateCode: "core_offline", reason: "离线", canLaunch: false }))).toContain("独立核心");
    expect(reason(guardStatus({ gateOpen: false, gateCode: "exit_policy_failed", canLaunch: false }))).toContain("出口校验");
    expect(reason(guardStatus({ reachable: false, gateOpen: false, gateCode: "guard_not_installed", reason: "未检测到 ClaudeGuard，请安装或检查自定义位置", canLaunch: false })))
      .toContain("未检测到 ClaudeGuard");
    expect(reason(guardStatus({ reachable: false, gateOpen: false, gateCode: "guard_not_running", reason: "已安装但无法连接，请打开 ClaudeGuard", canLaunch: false })))
      .toContain("已安装");
    for (const code of ["cli_missing", "proxy_incomplete", "manual_paused"]) {
      expect(reason(guardStatus({ gateCode: code, canLaunch: false }))).not.toContain("闸门");
    }
  });

  it("offers a matching action for each blocked Claude state", () => {
    const base = { ...useApp.getState(), switchingGuard: false };
    expect(claudeUnavailableAction({ ...base, guardEnabled: true, guard: guardStatus({ gateCode: "cli_missing", canLaunch: false }) })).toBe("claude-settings");
    expect(claudeUnavailableAction({ ...base, guardEnabled: true, guard: guardStatus({ gateOpen: false, gateCode: "core_offline", canLaunch: false }) })).toBe("open-guard");
    expect(claudeUnavailableAction({ ...base, guardEnabled: true, guard: guardStatus({ reachable: false, gateCode: "guard_not_installed", canLaunch: false }) })).toBeNull();
    expect(claudeUnavailableAction({ ...base, guardEnabled: true, guard: guardStatus() })).toBeNull();
    expect(claudeUnavailableAction({ ...base, guardEnabled: false, localClaudeBin: null })).toBe("claude-settings");
  });
});

describe("Claude login check", () => {
  it("checks once when protected mode becomes ready and again only after a new transition", async () => {
    const auth = vi.spyOn(mockBridge, "cliAuthStatus").mockResolvedValue({ loggedIn: false, authMethod: null });
    const status = vi.spyOn(mockBridge, "guardStatus");
    useApp.setState({ guardEnabled: true });

    status.mockResolvedValue(guardStatus({ canLaunch: false, gateOpen: false, gateCode: "core_offline" }));
    await useApp.getState().refreshGuard();
    expect(auth).not.toHaveBeenCalled();

    status.mockResolvedValue(guardStatus());
    await useApp.getState().refreshGuard();
    await vi.waitFor(() => expect(useApp.getState().authLoggedIn).toBe(false));
    expect(auth).toHaveBeenCalledTimes(1);

    await useApp.getState().refreshGuard();
    expect(auth).toHaveBeenCalledTimes(1);
  });

  it("keeps an unknown login result distinct from not logged in", async () => {
    vi.spyOn(mockBridge, "cliAuthStatus").mockRejectedValue(new Error("offline"));
    useApp.setState({ guardEnabled: true, authLoggedIn: false });
    await useApp.getState().checkAuth("/Users/demo/app");
    expect(useApp.getState().authLoggedIn).toBeNull();
  });
});

describe("Claude model cache invalidation", () => {
  const staleModels = [
    { value: "default", displayName: "Default (recommended)", supportedEffortLevels: ["high"] },
    { value: "opus", displayName: "custom/routed-model[1m]", description: "Custom Opus model (1M context)" },
  ];

  it("clears stale init cache, lastInit, and non-live tab init when settingsFingerprint changes externally", async () => {
    const routedProvider = {
      profiles: [],
      activeProfileId: null,
      appliedAtMs: null,
      changes: [],
      drift: [],
      settingsFingerprint: "fp-external-router",
    };
    const cleanProvider = {
      ...routedProvider,
      settingsFingerprint: "fp-official-clean",
    };
    const idleTab = {
      ...baseWelcome,
      id: "tab-idle",
      live: false,
      harness: "claude" as const,
      chat: { ...baseWelcome.chat, init: { models: staleModels } },
    };
    const liveTab = {
      ...baseWelcome,
      id: "tab-live",
      live: true,
      harness: "claude" as const,
      chat: { ...baseWelcome.chat, init: { models: staleModels } },
    };

    useApp.setState({
      guardEnabled: false,
      provider: routedProvider,
      lastInit: { models: staleModels },
      initModelCache: {
        "local:official": {
          fingerprint: "official:fp-external-router",
          models: staleModels,
          updatedAtMs: 100,
        },
      },
      tabs: { [idleTab.id]: idleTab, [liveTab.id]: liveTab },
    });

    vi.spyOn(mockBridge, "providerState").mockResolvedValue(cleanProvider);
    await useApp.getState().refreshProvider();

    const state = useApp.getState();
    expect(state.provider?.settingsFingerprint).toBe("fp-official-clean");
    expect(state.lastInit).toBeNull();
    expect(state.initModelCache["local:official"]).toBeUndefined();
    expect(state.tabs[idleTab.id]?.chat.init).toBeUndefined();
    expect(state.tabs[liveTab.id]?.chat.init?.models).toEqual(staleModels);
  });

  it("prunes legacy official cache on first provider load", async () => {
    useApp.setState({
      guardEnabled: true,
      provider: null,
      initModelCache: {
        official: {
          fingerprint: "official",
          models: staleModels,
          updatedAtMs: 100,
        },
      },
    });

    vi.spyOn(mockBridge, "providerState").mockResolvedValue({
      profiles: [],
      activeProfileId: null,
      appliedAtMs: null,
      changes: [],
      drift: [],
      settingsFingerprint: "fp-official-clean",
    });
    await useApp.getState().refreshProvider();

    expect(useApp.getState().initModelCache.official).toBeUndefined();
  });

  it("invalidates stale model cache when auth transitions to logged in or switches auth method", async () => {
    const cleanProvider = {
      profiles: [],
      activeProfileId: null,
      appliedAtMs: null,
      changes: [],
      drift: [],
      settingsFingerprint: "fp-official-clean",
    };
    useApp.setState({
      guardEnabled: false,
      provider: cleanProvider,
      authLoggedIn: false,
      authMethod: "api_key",
      lastInit: { models: staleModels },
      initModelCache: {
        "local:official": {
          fingerprint: "official:fp-official-clean",
          models: staleModels,
          updatedAtMs: 100,
        },
      },
    });

    vi.spyOn(mockBridge, "cliAuthStatus").mockResolvedValue({
      loggedIn: true,
      authMethod: "claude.ai",
    });
    await useApp.getState().checkAuth("/Users/demo/app");

    const state = useApp.getState();
    expect(state.authLoggedIn).toBe(true);
    expect(state.authMethod).toBe("claude.ai");
    expect(state.lastInit).toBeNull();
    expect(state.initModelCache["local:official"]).toBeUndefined();
  });
});
