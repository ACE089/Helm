import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderState } from "../bridge/types";
import { DEFAULT_SETTINGS, loadSettings, saveSettings, type SettingsSection } from "../settings";
import { TurnPlanCard } from "./TurnPlanCard";

const stateRef: {
  settings: typeof DEFAULT_SETTINGS;
  settingsSection: SettingsSection;
  provider: ProviderState | null;
  providerView: "restore" | undefined;
  guard: null;
  guardEnabled: boolean | null;
  switchingGuard: boolean;
  localClaudeBin: string | null | undefined;
  authLoggedIn: boolean | null;
  cliVersion: string | null;
  lastInit: null;
  initModelCache: Record<string, never>;
  recentModelPrefs: Record<string, never>;
  plugins: never[];
  tabs: Record<string, never>;
  activeTabId: string | null;
  welcomeTab: { harness: "claude" };
  tasksOpen: boolean;
  settingsOpen: boolean;
  recentProjects: string[];
  sessions: never[];
  workspace: { managedProjects: string[]; worktreeSpaces: never[]; sidebarView: "grouped" | "flat" | "cards"; sidebarNavStyle: "inline" | "rail" };
  harnessUsage: Record<string, undefined>;
  harnessStatuses: Record<string, { installed: boolean; version?: string; binPath?: string }>;
  harnessCatalog: Record<
    string,
    {
      defaultMode?: string;
      configOptions?: Array<{
        id: string;
        name: string;
        category?: string;
        type: "select";
        currentValue: string;
        options: Array<{ value: string; name: string }>;
      }>;
      updatedAtMs: number;
    }
  >;
  acpDefaults: Record<string, Record<string, string>>;
  harnessUpdates: Record<string, never>;
  harnessUpdateChecking: boolean;
  harnessUpdating: Record<string, boolean>;
  harnessUpdateResults: Record<string, never>;
  updateSettings: ReturnType<typeof vi.fn>;
  setSettingsOpen: ReturnType<typeof vi.fn>;
  openProvider: ReturnType<typeof vi.fn>;
  closeProvider: ReturnType<typeof vi.fn>;
  saveProfile: ReturnType<typeof vi.fn>;
  deleteProfile: ReturnType<typeof vi.fn>;
  applyProvider: ReturnType<typeof vi.fn>;
  restoreProvider: ReturnType<typeof vi.fn>;
  refreshGuard: ReturnType<typeof vi.fn>;
  refreshCliVersion: ReturnType<typeof vi.fn>;
  refreshLocalClaude: ReturnType<typeof vi.fn>;
  refreshHarnessStatus: ReturnType<typeof vi.fn>;
  setGuardEnabled: ReturnType<typeof vi.fn>;
  setAcpDefault: ReturnType<typeof vi.fn>;
  checkHarnessUpdates: ReturnType<typeof vi.fn>;
  runHarnessUpdate: ReturnType<typeof vi.fn>;
  showToast: ReturnType<typeof vi.fn>;
} = {
  settings: { ...DEFAULT_SETTINGS },
  settingsSection: "general",
  provider: null,
  providerView: undefined,
  guard: null,
  guardEnabled: false,
  switchingGuard: false,
  localClaudeBin: "/usr/local/bin/claude",
  authLoggedIn: true,
  cliVersion: "1.0.0",
  lastInit: null,
  initModelCache: {},
  recentModelPrefs: {},
  plugins: [],
  tabs: {},
  activeTabId: null,
  welcomeTab: { harness: "claude" },
  tasksOpen: false,
  settingsOpen: true,
  recentProjects: [],
  sessions: [],
  workspace: { managedProjects: [], worktreeSpaces: [], sidebarView: "grouped", sidebarNavStyle: "inline" },
  harnessUsage: {},
  harnessStatuses: { codex: { installed: false } },
  harnessCatalog: {},
  acpDefaults: {},
  harnessUpdates: {},
  harnessUpdateChecking: false,
  harnessUpdating: {},
  harnessUpdateResults: {},
  updateSettings: vi.fn(),
  setSettingsOpen: vi.fn(),
  openProvider: vi.fn(),
  closeProvider: vi.fn(),
  saveProfile: vi.fn(),
  deleteProfile: vi.fn(),
  applyProvider: vi.fn(),
  restoreProvider: vi.fn(),
  refreshGuard: vi.fn(),
  refreshCliVersion: vi.fn(),
  refreshLocalClaude: vi.fn(),
  refreshHarnessStatus: vi.fn(),
  setGuardEnabled: vi.fn(),
  setAcpDefault: vi.fn(),
  checkHarnessUpdates: vi.fn(),
  runHarnessUpdate: vi.fn(),
  showToast: vi.fn(),
};

vi.mock("../app-store", () => {
  const useApp = Object.assign(
    (selector: (s: typeof stateRef) => unknown) => selector(stateRef),
    { getState: () => stateRef },
  );
  return { useApp };
});

import { handleProviderPanelEscape, ProviderPanel } from "./ProviderPanel";
import { SettingSelect } from "./SettingSelect";
import {
  evaluatePositiveIntegerDraft,
  runDetectHarness,
  runDetectLocalClaude,
  runRefreshGuard,
  searchSettingsSectionIds,
  SettingsPage,
} from "./SettingsPage";

afterEach(() => {
  stateRef.settings = { ...DEFAULT_SETTINGS };
  stateRef.settingsSection = "general";
  stateRef.workspace = { managedProjects: [], worktreeSpaces: [], sidebarView: "grouped", sidebarNavStyle: "inline" };
  stateRef.provider = null;
  stateRef.providerView = undefined;
  stateRef.guardEnabled = false;
  stateRef.switchingGuard = false;
  stateRef.harnessStatuses = { codex: { installed: false } };
  stateRef.harnessCatalog = {};
  stateRef.acpDefaults = {};
});

function renderSection(section: SettingsSection, settingsPatch?: Partial<typeof DEFAULT_SETTINGS>) {
  stateRef.settingsSection = section;
  stateRef.settings = { ...DEFAULT_SETTINGS, ...settingsPatch };
  return renderToStaticMarkup(createElement(SettingsPage));
}

describe("Settings UX & accessibility regressions", () => {
  it("offers a selected layout and three sidebar previews in Appearance", () => {
    const html = renderSection("appearance");
    expect(html).toContain('role="group" aria-label="侧边栏布局"');
    expect(html.match(/class="theme-scene sidebar-sample"/g)).toHaveLength(3);
    expect(html).toContain('aria-label="按项目分组" aria-pressed="true"');
    expect(html).toContain('aria-label="项目卡片" aria-pressed="false"');
    expect(html).toContain('aria-label="平铺列表" aria-pressed="false"');
    expect(html).toContain('role="group" aria-label="导航栏样式"');
    expect(html).toContain('aria-label="顶部列表" aria-pressed="true"');
    expect(html).toContain('aria-label="左侧图标栏" aria-pressed="false"');
  });

  it("shows grouped navigation style choices only when grouped layout is selected", () => {
    stateRef.workspace = { ...stateRef.workspace, sidebarView: "grouped", sidebarNavStyle: "rail" };
    const groupedRail = renderSection("appearance");
    expect(groupedRail).toContain('role="group" aria-label="导航栏样式"');
    expect(groupedRail).toContain('aria-label="顶部列表" aria-pressed="false"');
    expect(groupedRail).toContain('aria-label="左侧图标栏" aria-pressed="true"');

    stateRef.workspace = { ...stateRef.workspace, sidebarView: "flat", sidebarNavStyle: "rail" };
    expect(renderSection("appearance")).not.toContain('aria-label="导航栏样式"');

    stateRef.workspace = { ...stateRef.workspace, sidebarView: "cards", sidebarNavStyle: "rail" };
    expect(renderSection("appearance")).not.toContain('aria-label="导航栏样式"');
  });

  it("offers opt-in archiving by inactivity in General", () => {
    const off = renderSection("general");
    expect(off).toContain('role="switch" aria-label="自动归档会话" aria-checked="false"');
    expect(off).not.toContain('aria-label="未活动天数"');
    const on = renderSection("general", { autoArchiveEnabled: true, autoArchiveDays: 14 });
    expect(on).toContain('role="switch" aria-label="自动归档会话" aria-checked="true"');
    expect(on).toContain('aria-label="未活动天数"');
    expect(on).toContain("将超过 14 天没有活动的会话移到「已归档」");
    expect(on).not.toContain("自动收起");
    expect(on).not.toContain("按数量");
    expect(renderSection("appearance", { autoArchiveEnabled: true })).not.toContain("自动归档会话");
  });

  it("routes automatic archive searches to General and layout searches to Appearance", () => {
    for (const query of ["自动归档会话", "自动归档", "未活动天数", "按天数", "archive", "days"]) {
      const matched = searchSettingsSectionIds(query);
      expect(matched, query).toContain("general");
      expect(matched, query).not.toContain("appearance");
    }

    expect(searchSettingsSectionIds("侧边栏布局")).toContain("appearance");
    expect(searchSettingsSectionIds("项目卡片")).toContain("appearance");
    for (const query of ["导航栏样式", "顶部列表", "左侧图标栏", "icon rail"]) {
      expect(searchSettingsSectionIds(query), query).toContain("appearance");
    }
  });

  it("renders Diff word highlight toggle in General, persists preference, and routes search keywords", () => {
    const on = renderSection("general");
    expect(on).toContain('role="switch" aria-label="Diff 词级高亮" aria-checked="true"');

    const off = renderSection("general", { diffWordHighlight: false });
    expect(off).toContain('role="switch" aria-label="Diff 词级高亮" aria-checked="false"');

    for (const query of ["Diff 词级高亮", "词级", "逐字", "高光", "inline", "word"]) {
      expect(searchSettingsSectionIds(query), query).toContain("general");
    }

    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    });
    try {
      expect(DEFAULT_SETTINGS.diffWordHighlight).toBe(true);
      expect(loadSettings().diffWordHighlight).toBe(true);
      saveSettings({ ...DEFAULT_SETTINGS, diffWordHighlight: false });
      expect(loadSettings().diffWordHighlight).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renders both sleep-prevention switches in General and routes search keywords to General", () => {
    const htmlOff = renderSection("general");
    expect(htmlOff).toContain('role="switch" aria-label="运行任务时防止系统休眠" aria-checked="false"');
    expect(htmlOff).toContain('role="switch" aria-label="有定时任务时防止系统休眠" aria-checked="false"');

    const htmlOn = renderSection("general", {
      preventSleepWhileRunning: true,
      preventSleepForSchedules: true,
    });
    expect(htmlOn).toContain('role="switch" aria-label="运行任务时防止系统休眠" aria-checked="true"');
    expect(htmlOn).toContain('role="switch" aria-label="有定时任务时防止系统休眠" aria-checked="true"');

    for (const query of ["防止系统休眠", "保持唤醒", "休眠", "定时任务", "sleep", "awake"]) {
      expect(searchSettingsSectionIds(query), query).toContain("general");
    }
  });

  it("keeps glass separate from the three appearance modes", () => {
    const html = renderSection("appearance", { theme: "dark", liquidGlass: true });
    expect(html.match(/data-preview="(system|light|dark)"/g)).toHaveLength(3);
    expect(html).toContain('aria-pressed="true" data-preview="dark"');
    expect(html).toContain('role="switch" aria-label="液态玻璃" aria-checked="true"');
    expect(html).not.toContain('data-preview="glass"');
  });

  it("marks active navigation with aria-current and segmented controls with aria-pressed", () => {
    const html = renderSection("general");

    expect(html).toContain('aria-label="设置分类"');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('aria-label="搜索设置"');
    expect(html).toContain('role="group" aria-label="默认运行环境"');
    expect(html).toContain('role="group" aria-label="Git 改动展示模式"');
    expect(html).toContain('aria-pressed="true"');
  });

  it("disables background-only notification toggle with explicit reason when all notification events are off, while keeping Dock badge independent", () => {
    const html = renderSection("tasks", {
      taskPending: false,
      taskErrors: false,
      taskDone: false,
      taskBackground: true,
      taskBadge: true,
    });

    expect(html).toContain("请先开启至少一项上方通知事件");
    expect(html).toContain('aria-label="仅在 Helm 位于后台时通知" aria-checked="true" disabled=""');
    expect(html).toContain("与上方通知开关独立，按待确认请求数显示");
    expect(html).toContain('aria-label="显示 Dock 待处理角标" aria-checked="true"');
    expect(html).not.toContain('aria-label="显示 Dock 待处理角标" aria-checked="true" disabled=""');
  });

  it("labels prompt suggestions and composer mascot switches, states prompt suggestion scope, and explains disabled font defaults", () => {
    const claudeHtml = renderSection("claude");
    expect(claudeHtml).toContain('aria-label="回合后提示建议"');
    expect(claudeHtml).toContain("仅对新启动的 Claude 会话生效");
    expect(claudeHtml).toContain('role="group" aria-label="默认思考强度"');

    const appearanceHtml = renderSection("appearance");
    expect(appearanceHtml).toContain('aria-label="输入框桌宠"');
    expect(appearanceHtml).toContain('title="已是默认值"');
  });

  it("explains why Codex history import is disabled when Codex CLI is not installed", () => {
    const codexHtml = renderSection("codex");
    expect(codexHtml).toContain('title="请先安装 Codex CLI"');
  });

  it("exposes tooltips on SettingSelect triggers even without filterLabel", () => {
    const html = renderToStaticMarkup(
      createElement(SettingSelect, {
        ariaLabel: "默认模型",
        value: "long-model",
        options: [{ value: "long-model", label: "Example Very Long Model Display Name" }],
        onChange: () => {},
      }),
    );

    expect(html).toContain('title="Example Very Long Model Display Name"');
    expect(html).toContain("max-w-full");
  });

  it("surfaces disabled reason tooltips in ProviderPanel for clean and active profiles", () => {
    stateRef.provider = {
      activeProfileId: "p1",
      appliedAtMs: 1_700_000_000_000,
      changes: [],
      drift: [],
      profiles: [
        {
          id: "p1",
          name: "Example Provider",
          baseUrl: "https://api.example.com/anthropic",
          host: "api.example.com",
          loopback: false,
          keyTail: "1234",
          model: "example-model",
          opusModel: null,
          sonnetModel: null,
          haikuModel: null,
          subagentModel: null,
          effortLevel: null,
          modelCapabilities: null,
          apiTimeoutMs: null,
          contextWindow: null,
          autoCompactWindow: null,
          route: "direct",
        },
      ],
    };

    const html = renderToStaticMarkup(createElement(ProviderPanel));
    expect(html).toContain('title="暂无未保存的修改"');
    expect(html).toContain('title="使用中的配置不能删除"');
  });

  it("treats empty maxLiveProcesses input as transient instead of invalid while validating non-empty values", () => {
    expect(evaluatePositiveIntegerDraft("")).toEqual({ kind: "empty" });
    expect(evaluatePositiveIntegerDraft("   ")).toEqual({ kind: "empty" });
    expect(evaluatePositiveIntegerDraft("0")).toEqual({ kind: "invalid" });
    expect(evaluatePositiveIntegerDraft("-2")).toEqual({ kind: "invalid" });
    expect(evaluatePositiveIntegerDraft("1.5")).toEqual({ kind: "invalid" });
    expect(evaluatePositiveIntegerDraft("abc")).toEqual({ kind: "invalid" });
    expect(evaluatePositiveIntegerDraft("999999999999999999999")).toEqual({ kind: "invalid" });
    expect(evaluatePositiveIntegerDraft("1")).toEqual({ kind: "valid", value: 1 });
    expect(evaluatePositiveIntegerDraft(" 6 ")).toEqual({ kind: "valid", value: 6 });
  });

  it("labels Claude, Codex, ACP, and Experimental AI commit SettingSelect triggers with accessible aria-label attributes", () => {
    const claudeHtml = renderSection("claude");
    expect(claudeHtml).toContain('aria-label="默认模型"');
    expect(claudeHtml).not.toContain('aria-label="输出语言"');

    const experimentsAutoHtml = renderSection("experiments");
    expect(experimentsAutoHtml).toContain("AI 提交信息");
    expect(experimentsAutoHtml).toContain('aria-label="提交信息运行环境"');
    expect(experimentsAutoHtml).toContain('aria-label="输出语言"');
    expect(experimentsAutoHtml).not.toContain('aria-label="提交信息模型"');

    const experimentsClaudeHtml = renderSection("experiments", {
      commitHarness: "claude",
      commitModel: "sonnet",
      commitEffort: "low",
    });
    expect(experimentsClaudeHtml).toContain('aria-label="提交信息模型"');
    expect(experimentsClaudeHtml).toContain('aria-label="提交信息推理强度"');

    stateRef.harnessCatalog = {
      codex: {
        updatedAtMs: 1_700_000_000_000,
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "m1",
            options: [{ value: "m1", name: "Example Model" }],
          },
          {
            id: "thought_level",
            name: "Reasoning",
            category: "thought_level",
            type: "select",
            currentValue: "low",
            options: [
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
            ],
          },
        ],
      },
      antigravity: {
        updatedAtMs: 1_700_000_000_000,
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "agy-pro",
            options: [{ value: "agy-pro", name: "Antigravity Pro" }],
          },
          {
            id: "thought_level",
            name: "Thinking",
            category: "thought_level",
            type: "select",
            currentValue: "high",
            options: [
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
            ],
          },
        ],
      },
    };
    const experimentsAgyHtml = renderSection("experiments", {
      commitHarness: "antigravity",
      commitModel: "agy-pro",
      commitEffort: "high",
    });
    expect(experimentsAgyHtml).toContain('aria-label="提交信息模型"');
    expect(experimentsAgyHtml).toContain('aria-label="提交信息推理强度"');
    expect(experimentsAgyHtml).toContain("Antigravity Pro");

    const codexHtml = renderSection("codex");
    expect(codexHtml).toContain('aria-label="权限"');
    expect(codexHtml).toContain('aria-label="模型"');
    expect(codexHtml).not.toContain("不使用 Claude 的模型来源和提交信息生成");

    const agyHtml = renderSection("antigravity");
    expect(agyHtml).not.toContain("不提供 AI 生成提交信息");
  });

  it("shows Kimi's local permission default without a global mode selector", () => {
    stateRef.acpDefaults = { kimi: { mode: "auto" } };
    const withoutCatalog = renderSection("kimi");
    expect(withoutCatalog).toContain(">跟随 CLI<");
    expect(withoutCatalog).not.toContain('aria-label="模式"');

    stateRef.harnessCatalog = { kimi: { configOptions: [], defaultMode: "yolo", updatedAtMs: 1 } };
    const withCatalog = renderSection("kimi");
    expect(withCatalog).toContain("跟随 CLI · 按需询问");
    expect(withCatalog).toContain("旧版可能也会放行敏感操作");
    expect(withCatalog).toContain("text-warn");
    expect(withCatalog).not.toContain('aria-label="模式"');
  });

  it("offers Antigravity's mode controls before a conversation when the catalog is empty", () => {
    const html = renderSection("antigravity");
    expect(html).toContain('aria-label="模式"');
    expect(html).toContain(">跟随 CLI<");
    expect(html).not.toContain("发送第一条 Antigravity 消息后");
  });

  it("cancels ProviderPanel sub-state on Escape before closing and respects defaultPrevented and IME", () => {
    const makeEvent = (overrides: Partial<{
      key: string;
      defaultPrevented: boolean;
      isComposing: boolean;
      keyCode: number;
    }> = {}) => ({
      key: "Escape",
      defaultPrevented: false,
      isComposing: false,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      ...overrides,
    });

    const close = vi.fn();
    const prevented = makeEvent({ defaultPrevented: true });
    expect(handleProviderPanelEscape(prevented, () => true, close)).toBe("ignored");
    expect(prevented.preventDefault).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();

    const ime = makeEvent({ isComposing: true });
    expect(handleProviderPanelEscape(ime, () => true, close)).toBe("ignored");
    expect(ime.preventDefault).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();

    const dismiss = vi.fn(() => true);
    const subEvent = makeEvent();
    expect(handleProviderPanelEscape(subEvent, dismiss, close)).toBe("dismissed-substate");
    expect(subEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(subEvent.stopPropagation).toHaveBeenCalledTimes(1);
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();

    const closeEvent = makeEvent();
    expect(handleProviderPanelEscape(closeEvent, null, close)).toBe("closed-panel");
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("does not emit success toasts when guard, local Claude, or harness detection fails", async () => {
    const showToast = vi.fn();

    // Guard: null status after refresh -> warn, not success.
    expect(
      await runRefreshGuard({
        refreshGuard: async () => {},
        refreshCliVersion: async () => {},
        getGuard: () => null,
        showToast,
      }),
    ).toBe(false);
    expect(showToast).toHaveBeenLastCalledWith("未检测到运行中的 ClaudeGuard", "warn");

    // Guard: thrown error -> warn, not success.
    showToast.mockClear();
    expect(
      await runRefreshGuard({
        refreshGuard: async () => {
          throw new Error("boom");
        },
        refreshCliVersion: async () => {},
        getGuard: () => ({ reachable: true }),
        showToast,
      }),
    ).toBe(false);
    expect(showToast).toHaveBeenLastCalledWith("boom", "warn");

    // Guard: reachable status -> info success.
    showToast.mockClear();
    expect(
      await runRefreshGuard({
        refreshGuard: async () => {},
        refreshCliVersion: async () => {},
        getGuard: () => ({ reachable: true }),
        showToast,
      }),
    ).toBe(true);
    expect(showToast).toHaveBeenLastCalledWith("已刷新网关与 CLI 状态", "info");

    // Local Claude: store caught error and emitted a warn toast -> do not overwrite with success.
    showToast.mockClear();
    let toast: { id: number; level: "info" | "warn" | "error" } | null = null;
    expect(
      await runDetectLocalClaude({
        refreshLocalClaude: async () => {
          toast = { id: 2, level: "warn" };
        },
        getToast: () => toast,
        showToast,
      }),
    ).toBe(false);
    expect(showToast).not.toHaveBeenCalled();

    // Local Claude: rejected promise -> warn, not success.
    showToast.mockClear();
    expect(
      await runDetectLocalClaude({
        refreshLocalClaude: async () => {
          throw new Error("spawn failed");
        },
        getToast: () => null,
        showToast,
      }),
    ).toBe(false);
    expect(showToast).toHaveBeenLastCalledWith("无法检测 Claude Code CLI：spawn failed", "warn");

    // Local Claude: clean refresh -> info success.
    showToast.mockClear();
    expect(
      await runDetectLocalClaude({
        refreshLocalClaude: async () => {},
        getToast: () => null,
        showToast,
      }),
    ).toBe(true);
    expect(showToast).toHaveBeenLastCalledWith("已完成本机 Claude CLI 检测", "info");

    // Harness: missing status after Promise.allSettled failure -> do not toast success.
    showToast.mockClear();
    expect(
      await runDetectHarness({
        agent: "codex",
        refreshHarnessStatus: async () => {},
        getStatus: () => undefined,
        showToast,
      }),
    ).toBe(false);
    expect(showToast).not.toHaveBeenCalled();

    // Harness: cached status kept unchanged after silent Promise.allSettled failure -> do not toast success.
    showToast.mockClear();
    const staleStatus = { installed: true, version: "1.0.0" };
    expect(
      await runDetectHarness({
        agent: "codex",
        refreshHarnessStatus: async () => {},
        getStatus: () => staleStatus,
        showToast,
      }),
    ).toBe(false);
    expect(showToast).not.toHaveBeenCalled();

    // Harness: thrown error -> error toast, not success.
    showToast.mockClear();
    expect(
      await runDetectHarness({
        agent: "codex",
        refreshHarnessStatus: async () => {
          throw new Error("probe error");
        },
        getStatus: () => staleStatus,
        showToast,
      }),
    ).toBe(false);
    expect(showToast).toHaveBeenLastCalledWith("probe error", "error");

    // Harness: fresh status object written -> info success.
    showToast.mockClear();
    let currentStatus = staleStatus;
    expect(
      await runDetectHarness({
        agent: "codex",
        refreshHarnessStatus: async () => {
          currentStatus = { installed: true, version: "1.0.0" };
        },
        getStatus: () => currentStatus,
        showToast,
      }),
    ).toBe(true);
    expect(showToast).toHaveBeenLastCalledWith("已完成运行环境检测", "info");
  });

  it("renders decoupled content translation toggles with shared Google defaults in experiments", () => {
    const defaultHtml = renderSection("experiments");
    expect(defaultHtml).toContain("内容翻译");
    expect(defaultHtml).toContain('<div class="setting-label text-ink">思考过程</div>');
    expect(defaultHtml).toContain('<div class="setting-label text-ink">执行计划</div>');
    expect(defaultHtml).toContain('aria-label="思考过程翻译"');
    expect(defaultHtml).toContain('aria-label="执行计划翻译"');
    expect(defaultHtml).toContain('aria-label="翻译服务"');
    expect(defaultHtml).toContain("Google 翻译");
    // Plan-only mode explains manual sending without requiring thinking's auto-send approval button.
    expect(defaultHtml).toContain("点击执行计划右上角的「翻译」时，会将当前计划文本发送至 Google 翻译。");
    expect(defaultHtml).not.toContain("允许发送");

    const bothOffHtml = renderSection("experiments", {
      translation: { ...DEFAULT_SETTINGS.translation, enabled: false, planEnabled: false },
    });
    expect(bothOffHtml).toContain('aria-label="思考过程翻译"');
    expect(bothOffHtml).toContain('aria-label="执行计划翻译"');
    expect(bothOffHtml).not.toContain('aria-label="翻译服务"');

    const thinkingAndPlanHtml = renderSection("experiments", {
      translation: { ...DEFAULT_SETTINGS.translation, enabled: true, planEnabled: true, provider: "google" },
    });
    expect(thinkingAndPlanHtml).toContain("允许发送");
    expect(thinkingAndPlanHtml).toContain("思考过程在确认前不会自动发送。");

    expect(searchSettingsSectionIds("内容翻译")).toContain("experiments");
    expect(searchSettingsSectionIds("执行计划翻译")).toContain("experiments");

    // Verify TurnPlanCard respects the decoupled planEnabled toggle.
    const samplePlan = {
      steps: [{ title: "Add backend Drop stash and tests", status: "in_progress" as const }],
    };
    stateRef.settings = { ...DEFAULT_SETTINGS };
    const planEnabledHtml = renderToStaticMarkup(createElement(TurnPlanCard, { live: true, plan: samplePlan }));
    expect(planEnabledHtml).toContain(">翻译<");
    expect(planEnabledHtml).toContain('title="翻译 · Google 翻译"');

    stateRef.settings = {
      ...DEFAULT_SETTINGS,
      translation: { ...DEFAULT_SETTINGS.translation, enabled: true, planEnabled: false },
    };
    const planDisabledHtml = renderToStaticMarkup(createElement(TurnPlanCard, { live: true, plan: samplePlan }));
    expect(planDisabledHtml).not.toContain(">翻译<");
  });
});
