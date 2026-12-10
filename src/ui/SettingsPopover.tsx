import { useEffect, useMemo, useState, type ReactNode } from "react";
import { isImeComposing } from "./ime";
import { bridge, type UiMode } from "../bridge";
import { useApp } from "../app-store";
import {
  activeProviderProfile,
  providerSourceKey,
  resolveCatalogModels,
} from "../provider/model-catalog";
import { relativeTime } from "../format";
import { formatTokenSetting } from "../provider/context-window";
import { ACP_TURBO_MODE, acpOptionLabel, acpOptionValueLabel } from "../harness";
import { resolveAcpThoughtChoices } from "../chat/acp-thought";
import type { CommitLanguage, ReviewViewMode, SettingsSection, ThemeMode } from "../settings";
import {
  IconAlertCircle,
  IconCheck,
  IconCheckCircle,
  IconCopy,
  IconHarnessAntigravity,
  IconHarnessClaude,
  IconRefresh,
  IconSearch,
  IconSettings,
  IconSliders,
  IconSparkles,
  IconX,
} from "./Icons";
import { PermissionModeIcon } from "./PermissionModeIcon";
import { PillMenu, type PillOption } from "./PillMenu";
import { SHORTCUTS, shortcutLabel } from "./shortcuts";
import { SettingSelect } from "./SettingSelect";
import { QuotaRows } from "./QuotaRows";

const MODE_LABELS: Record<UiMode, string> = {
  default: "必要时询问",
  auto: "自动模式",
  acceptEdits: "自动编辑",
  plan: "计划模式",
  bypass: "全放行",
};

const MODE_OPTIONS: { value: UiMode; label: string; desc: string; warn?: boolean }[] = [
  { value: "default", label: "必要时询问", desc: "执行修改或命令前弹窗确认" },
  { value: "auto", label: "自动模式", desc: "由官方安全分类器自动评估并放行常规操作" },
  { value: "acceptEdits", label: "自动编辑", desc: "自动允许文件编辑，命令仍需确认" },
  { value: "plan", label: "计划模式", desc: "只读分析并先制定执行计划" },
  { value: "bypass", label: "全放行", desc: "除人工问答外自动允许工具调用", warn: true },
];

const MODE_PILL_OPTIONS: PillOption[] = MODE_OPTIONS.map((option) => ({
  value: option.value,
  label: option.label,
  description: option.desc,
  warn: option.warn,
  icon: <PermissionModeIcon mode={option.value} size={16} />,
}));

const EFFORT_LABELS: Record<string, string> = {
  default: "固定默认",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "超高",
  max: "最大",
};

const EFFORT_OPTIONS: { value: string; label: string }[] = [
  { value: "", label: "跟随最近新会话" },
  { value: "default", label: "固定为默认" },
  { value: "low", label: "低" },
  { value: "medium", label: "中" },
  { value: "high", label: "高" },
  { value: "xhigh", label: "超高" },
  { value: "max", label: "最大" },
];

const SECTIONS: {
  id: SettingsSection;
  label: string;
  subtitle: string;
  keywords: string;
  icon: (active: boolean) => ReactNode;
}[] = [
  {
    id: "general",
    label: "通用",
    subtitle: "配置运行环境、改动审查视图与快捷键",
    keywords: "通用 默认运行环境 跟随最近 快捷键 改动 review 仓库 简洁 文件列表 diff general harness keyboard shortcut",
    icon: (active) => <IconSliders size={15} className={active ? "text-ink" : "text-muted"} />,
  },
  {
    id: "appearance",
    label: "外观",
    subtitle: "选择界面主题风格，实时预览并立即生效",
    keywords: "外观 主题 深色 浅色 跟随系统 theme appearance dark light system",
    icon: (active) => <IconSparkles size={15} className={active ? "text-ink" : "text-muted"} />,
  },
  {
    id: "claude",
    label: "Claude",
    subtitle: "经 ClaudeGuard 启动的 Claude CLI",
    keywords: "AI 提交信息 输出语言 自定义语言 补充要求 commit message 新会话默认值 默认权限模式 默认模型 默认思考强度 回合后提示建议 模型来源 当前模型来源 映射模型与路由 管理模型来源配置 网关与状态 ClaudeGuard 连接状态 出口与租约 Claude CLI 路径与版本 权限 模式 思考 强度 建议 官方 自配置 provider base url api key settings guard default mode model effort prompt suggestion",
    icon: (active) => <IconHarnessClaude size={15} className={active ? "text-ink" : "text-muted"} />,
  },
  {
    id: "antigravity",
    label: "Antigravity",
    subtitle: "Helm 只是 Antigravity 自带运行环境的界面：不代理请求，不经过 ClaudeGuard，网络设置沿用你的终端环境",
    keywords: "状态 安装状态 安装 版本 二进制路径 路径 登录 新会话默认值 模型 模式 思考强度 模型列表更新于 限制 会话回退 分叉 侧边聊天 模型来源配置 额度 AI 生成提交信息 install version login model mode",
    icon: (active) => <IconHarnessAntigravity size={15} className={active ? "text-ink" : "text-muted"} />,
  },
];

function SettingCard({ children }: { children: ReactNode }) {
  return (
    <div className="divide-y divide-line rounded-[12px] border border-line bg-surface/50">
      {children}
    </div>
  );
}

function SettingRow({
  title,
  description,
  control,
}: {
  title: ReactNode;
  description?: ReactNode;
  control: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3.5">
      <div className="min-w-0 flex-1">
        <div className="text-[13.5px] font-medium text-ink">{title}</div>
        {description && <div className="mt-0.5 text-[12px] text-muted">{description}</div>}
      </div>
      <div className="shrink-0">{control}</div>
    </div>
  );
}

function ThemePreviewCard({
  mode,
  title,
  description,
  selected,
  onSelect,
}: {
  mode: ThemeMode;
  title: string;
  description: string;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className={`group flex flex-col overflow-hidden rounded-[12px] border text-left transition-all ${
        selected
          ? "border-blue bg-blue-soft/30 ring-1 ring-blue/40"
          : "border-line bg-surface/50 hover:border-line-strong hover:bg-hover"
      }`}
    >
      {/* Mini UI wireframe preview */}
      <div className="relative h-20 w-full overflow-hidden border-b border-line/70 p-2.5">
        {mode === "light" && (
          <div className="flex h-full w-full overflow-hidden rounded-[7px] border border-black/10 bg-white">
            <div className="w-1/3 border-r border-black/8 bg-[#f5f5f7] p-1.5">
              <div className="h-1.5 w-8 rounded-full bg-black/20" />
              <div className="mt-1.5 h-1.5 w-10 rounded-full bg-black/10" />
              <div className="mt-1 h-1.5 w-7 rounded-full bg-black/10" />
            </div>
            <div className="flex flex-1 flex-col justify-between p-2">
              <div className="ml-auto h-2.5 w-12 rounded-md bg-[#eef0f3]" />
              <div className="h-3 w-full rounded-md border border-black/10 bg-white" />
            </div>
          </div>
        )}
        {mode === "dark" && (
          <div className="flex h-full w-full overflow-hidden rounded-[7px] border border-white/10 bg-[#141416]">
            <div className="w-1/3 border-r border-white/8 bg-[#1b1b1e] p-1.5">
              <div className="h-1.5 w-8 rounded-full bg-white/25" />
              <div className="mt-1.5 h-1.5 w-10 rounded-full bg-white/12" />
              <div className="mt-1 h-1.5 w-7 rounded-full bg-white/12" />
            </div>
            <div className="flex flex-1 flex-col justify-between p-2">
              <div className="ml-auto h-2.5 w-12 rounded-md bg-[#26262a]" />
              <div className="h-3 w-full rounded-md border border-white/12 bg-[#222226]" />
            </div>
          </div>
        )}
        {mode === "system" && (
          <div className="relative flex h-full w-full overflow-hidden rounded-[7px] border border-line-strong">
            <div className="flex w-1/2 flex-col justify-between bg-white p-2">
              <div className="h-1.5 w-7 rounded-full bg-black/20" />
              <div className="h-2.5 w-full rounded bg-[#f0f1f4]" />
            </div>
            <div className="flex w-1/2 flex-col justify-between bg-[#141416] p-2">
              <div className="ml-auto h-1.5 w-7 rounded-full bg-white/25" />
              <div className="h-2.5 w-full rounded bg-[#26262a]" />
            </div>
          </div>
        )}
      </div>
      <div className="flex items-center justify-between gap-2 px-3 py-2.5">
        <div className="min-w-0">
          <div className="text-[13px] font-medium text-ink">{title}</div>
          <div className="truncate text-[11.5px] text-muted">{description}</div>
        </div>
        {selected && (
          <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-blue text-white">
            <IconCheck size={12} />
          </span>
        )}
      </div>
    </button>
  );
}

export function SettingsPopover() {
  const settings = useApp((state) => state.settings);
  const lastInit = useApp((state) => state.lastInit);
  const initModelCache = useApp((state) => state.initModelCache);
  const recentModelPrefs = useApp((state) => state.recentModelPrefs);
  const provider = useApp((state) => state.provider);
  const guard = useApp((state) => state.guard);
  const cliVersion = useApp((state) => state.cliVersion);
  const initialSection = useApp((state) => state.settingsSection);
  const status = useApp((state) => state.harnessStatuses.antigravity);
  const catalog = useApp((state) => state.harnessCatalog.antigravity);
  const defaults = useApp((state) => state.acpDefaults.antigravity);
  const usage = useApp((state) => state.harnessUsage.antigravity);
  const { updateSettings, setSettingsOpen, openProvider, refreshGuard, refreshCliVersion, refreshHarnessStatus, setAcpDefault } = useApp.getState();

  const [section, setSection] = useState<SettingsSection>(initialSection);
  const [search, setSearch] = useState("");
  const [refreshingGuard, setRefreshingGuard] = useState(false);
  useEffect(() => setSection(initialSection), [initialSection]);
  useEffect(() => {
    if (section === "antigravity") void useApp.getState().refreshHarnessUsage("antigravity");
  }, [section]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape") setSettingsOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [setSettingsOpen]);

  const activeProfile = activeProviderProfile(provider);
  const sourceKey = providerSourceKey(provider);
  const recentPref = recentModelPrefs[sourceKey];

  const catalogModels = useMemo(
    () => resolveCatalogModels({ lastInit, initModelCache, provider }),
    [lastInit, initModelCache, provider],
  );

  const modelOptions = useMemo(
    () => [
      { value: "", label: "跟随最近新会话使用（自动记忆）" },
      { value: "default", label: "固定为默认（CLI / 配置决定）" },
      ...catalogModels
        .filter((model) => model.value !== "default")
        .map((model) => ({
          value: model.value,
          label: model.description ? `${model.displayName} · ${model.value}` : model.displayName,
        })),
    ],
    [catalogModels],
  );

  const sourceLabel = activeProfile ? `自配置「${activeProfile.name}」` : "官方登录";
  const rememberedModelLabel = recentPref?.model
    ? (catalogModels.find((m) => m.value === recentPref.model)?.displayName ?? recentPref.model)
    : "默认";
  const rememberedEffortLabel = recentPref?.effort
    ? (EFFORT_LABELS[recentPref.effort] ?? recentPref.effort)
    : "默认";

  const visibleSections = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return SECTIONS;
    const matched = SECTIONS.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.subtitle.toLowerCase().includes(q) ||
        item.keywords.toLowerCase().includes(q) ||
        (item.id === "general" && SHORTCUTS.some((shortcut) => `${shortcut.description} ${shortcutLabel(shortcut.id)}`.toLowerCase().includes(q))) ||
        (item.id === "antigravity" && (catalog?.configOptions ?? []).some((option) =>
          `${option.name} ${option.id} ${acpOptionLabel(option)} ${option.options.map((value) => `${value.name} ${value.value}`).join(" ")}`.toLowerCase().includes(q))),
    );
    return matched.length > 0 ? matched : SECTIONS;
  }, [search, catalog]);

  useEffect(() => {
    if (!visibleSections.some((s) => s.id === section)) {
      setSection(visibleSections[0].id);
    }
  }, [visibleSections, section]);

  const activeMeta = SECTIONS.find((s) => s.id === section) ?? SECTIONS[0];

  const handleRefreshGuard = async () => {
    setRefreshingGuard(true);
    try {
      await refreshGuard();
      await refreshCliVersion();
    } finally {
      setRefreshingGuard(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/35 p-4 backdrop-blur-[2px]"
      onMouseDown={() => setSettingsOpen(false)}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="设置"
        onMouseDown={(event) => event.stopPropagation()}
        className="flex h-[min(560px,84vh)] w-[min(780px,92vw)] overflow-hidden rounded-[16px] border border-line-strong bg-canvas shadow-2xl"
      >
        {/* Left Navigation Sidebar */}
        <div className="flex w-[204px] shrink-0 flex-col border-r border-line/70 bg-surface p-3">
          <div className="mb-2.5 flex items-center rounded-[8px] bg-hover/80 px-2.5 py-1.5 text-muted focus-within:bg-active/70">
            <IconSearch size={13.5} className="shrink-0 text-muted" />
            <input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="搜索设置"
              className="min-w-0 flex-1 bg-transparent pl-2 text-[12.5px] text-ink outline-none placeholder:text-muted"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch("")}
                aria-label="清除搜索"
                className="ml-1 text-muted hover:text-ink"
              >
                <IconX size={12} />
              </button>
            )}
          </div>

          <nav className="flex flex-1 flex-col gap-0.5 overflow-y-auto">
            {visibleSections.map((item, index) => {
              const active = item.id === section;
              const harnessGroup = item.id === "claude" || item.id === "antigravity";
              const previous = visibleSections[index - 1];
              const previousHarness = previous && (previous.id === "claude" || previous.id === "antigravity");
              return (
                <div key={item.id}>
                  {(!previous || harnessGroup !== previousHarness) && (
                    <div className="px-2 pb-1 pt-2 text-[11px] font-medium text-subtle">
                      {harnessGroup ? "运行环境" : "设置"}
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={() => setSection(item.id)}
                    className={`flex w-full items-center gap-2.5 rounded-[8px] px-2.5 py-1.5 text-left text-[13px] transition-colors ${
                      active
                        ? "bg-active font-medium text-ink"
                        : "text-muted hover:bg-hover hover:text-ink"
                    }`}
                  >
                    {item.icon(active)}
                    <span className="truncate">{item.label}</span>
                  </button>
                </div>
              );
            })}
          </nav>

          <div className="flex items-center gap-2 px-2.5 pt-2 text-[11.5px] text-subtle">
            <IconSettings size={13} />
            <span>Helm · v0.1.0</span>
          </div>
        </div>

        {/* Right Content Area */}
        <div className="flex min-w-0 flex-1 flex-col bg-canvas">
          <div className="flex shrink-0 items-start justify-between gap-4 px-7 pb-4 pt-6">
            <div className="min-w-0">
              <h2 className="text-[18px] font-semibold tracking-tight text-ink">
                {activeMeta.label}
              </h2>
              <p className="mt-0.5 text-[12.5px] text-muted">{activeMeta.subtitle}</p>
            </div>
            <button
              type="button"
              onClick={() => setSettingsOpen(false)}
              title="关闭 (Esc)"
              aria-label="关闭设置"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px] text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <IconX size={16} />
            </button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-7 pb-7">
            {section === "general" && (
              <div className="space-y-4">
                <SettingCard>
                  <SettingRow
                    title="默认运行环境"
                    description="新建会话时使用的运行环境"
                    control={
                      <div className="flex rounded-lg border border-line bg-canvas p-0.5">
                        {([{ value: "recent", label: "跟随最近" }, { value: "claude", label: "Claude" }, { value: "antigravity", label: "Antigravity" }] as const).map((option) => (
                          <button key={option.value} type="button" onClick={() => updateSettings({ defaultHarness: option.value })}
                            className={`rounded-md px-2 py-1 text-[12px] transition-colors ${settings.defaultHarness === option.value ? "bg-active text-ink" : "text-muted hover:bg-hover hover:text-ink"}`}>
                            {option.label}
                          </button>
                        ))}
                      </div>
                    }
                  />
                  <SettingRow
                    title="改动 / Review 展示模式"
                    description="按 Git 仓库分组并支持提交操作，或切换为纯文件手风琴 Diff 列表"
                    control={
                      <div className="flex rounded-lg border border-line bg-canvas p-0.5">
                        {([
                          { value: "repo", label: "Git 仓库" },
                          { value: "files", label: "简洁文件" },
                        ] as { value: ReviewViewMode; label: string }[]).map((option) => (
                          <button
                            key={option.value}
                            type="button"
                            onClick={() => updateSettings({ reviewViewMode: option.value })}
                            className={`rounded-md px-2.5 py-1 text-[12px] transition-colors ${
                              settings.reviewViewMode === option.value
                                ? "bg-active font-medium text-ink"
                                : "text-muted hover:bg-hover hover:text-ink"
                            }`}
                          >
                            {option.label}
                          </button>
                        ))}
                      </div>
                    }
                  />
                </SettingCard>
                <h3 className="text-[13px] font-medium text-muted">快捷键</h3>
                <SettingCard>
                  <div className="grid grid-cols-2 gap-x-6 px-4 py-2">
                    {SHORTCUTS.map((shortcut) => <div key={shortcut.id} className="flex h-9 items-center justify-between gap-2 text-[12px] text-muted">
                      <span>{shortcut.description}</span><kbd className="rounded border border-line bg-canvas px-1.5 py-0.5 font-mono text-ink">{shortcutLabel(shortcut.id)}</kbd>
                    </div>)}
                  </div>
                </SettingCard>
              </div>
            )}

            {section === "claude" && (
              <div className="space-y-4">
                <h3 className="text-[13px] font-medium text-muted">新会话默认值</h3>
                <SettingCard>
                  <SettingRow
                    title="默认权限模式"
                    description={
                      MODE_OPTIONS.find((m) => m.value === settings.defaultMode)?.desc ??
                      "新建会话时应用的工具执行权限策略"
                    }
                    control={
                      <PillMenu
                        icon={
                          <PermissionModeIcon
                            mode={settings.defaultMode}
                            size={14}
                            className={
                              settings.defaultMode === "bypass"
                                ? "text-warn"
                                : settings.defaultMode === "plan"
                                  ? "text-blue"
                                  : "text-ink/75"
                            }
                          />
                        }
                        label={MODE_LABELS[settings.defaultMode]}
                        value={settings.defaultMode}
                        options={MODE_PILL_OPTIONS}
                        warn={settings.defaultMode === "bypass"}
                        align="right"
                        placement="bottom"
                        triggerClassName={`inline-flex h-8 w-[220px] items-center justify-between gap-2 rounded-lg border border-line bg-canvas px-2.5 text-[12.5px] outline-none transition-colors hover:border-line-strong hover:bg-hover [&>span:nth-child(2)]:flex-1 [&>span:nth-child(2)]:text-left ${
                          settings.defaultMode === "bypass" ? "text-warn" : "text-ink"
                        }`}
                        onChange={(value) => updateSettings({ defaultMode: value as UiMode })}
                      />
                    }
                  />
                  <SettingRow
                    title="默认模型"
                    description={
                      settings.defaultModel === null
                        ? recentPref
                          ? `当前「${sourceLabel}」最近记忆：${rememberedModelLabel} · 思考 ${rememberedEffortLabel}`
                          : `将自动记忆「${sourceLabel}」最近在新会话中选择的模型（当前尚未记录）`
                        : `新建对话时固定预选的模型档位（当前「${sourceLabel}」记忆：${rememberedModelLabel} · 思考 ${rememberedEffortLabel}）`
                    }
                    control={
                      <SettingSelect
                        value={settings.defaultModel ?? ""}
                        onChange={(value) => updateSettings({ defaultModel: value || null })}
                        options={modelOptions}
                      />
                    }
                  />
                  <div className="px-4 py-3.5">
                    <div className="text-[13.5px] font-medium text-ink">默认思考强度</div>
                    <div className="mt-0.5 text-[12px] text-muted">
                      控制新会话默认启用多深度的推理链（需所选模型支持）
                    </div>
                    <div className="mt-3 flex flex-wrap gap-1.5">
                      {EFFORT_OPTIONS.map((opt) => {
                        const active = (settings.defaultEffort ?? "") === opt.value;
                        return (
                          <button
                            key={opt.value || "default"}
                            type="button"
                            onClick={() => updateSettings({ defaultEffort: opt.value || null })}
                            className={`rounded-[8px] border px-3 py-1.5 text-[12.5px] transition-colors ${
                              active
                                ? "border-blue bg-blue-soft font-medium text-blue"
                                : "border-line bg-canvas text-muted hover:bg-hover hover:text-ink"
                            }`}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  <SettingRow
                    title="回合后提示建议"
                    description="每轮回复结束后显示预测的下一步指令建议"
                    control={
                      <button
                        type="button"
                        role="switch"
                        aria-checked={settings.promptSuggestions}
                        onClick={() =>
                          updateSettings({ promptSuggestions: !settings.promptSuggestions })
                        }
                        className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors ${
                          settings.promptSuggestions
                            ? "border-blue bg-blue"
                            : "border-line-strong bg-hover"
                        }`}
                      >
                        <span
                          className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform ${
                            settings.promptSuggestions ? "translate-x-[18px]" : "translate-x-[2px]"
                          }`}
                        />
                      </button>
                    }
                  />
                </SettingCard>
                <h3 className="text-[13px] font-medium text-muted">AI 提交信息</h3>
                <SettingCard>
                  <SettingRow title="输出语言" description="自动模式参考最近提交的标题，无历史时使用 Helm 界面语言"
                    control={<SettingSelect value={settings.commitLanguage}
                      options={[{ value: "auto", label: "自动" }, { value: "zh", label: "简体中文" }, { value: "en", label: "英文" }, { value: "custom", label: "自定义" }]}
                      onChange={(value) => updateSettings({ commitLanguage: value as CommitLanguage })} />} />
                  {settings.commitLanguage === "custom" && <SettingRow title="自定义语言" description="留空时使用自动模式"
                    control={<input aria-label="自定义语言" placeholder="例如：繁體中文" value={settings.commitCustomLanguage}
                      className="rounded-lg border border-line bg-canvas px-3 py-2 text-sm text-ink"
                      onChange={(event) => updateSettings({ commitCustomLanguage: event.target.value })} />} />}
                  <label className="block px-4 py-3 text-[13.5px] font-medium text-ink">补充要求
                    <textarea value={settings.commitInstructions} rows={2} placeholder="例如：正文说明用户可见的影响"
                      className="mt-2 block w-full rounded-lg border border-line bg-canvas px-3 py-2 text-sm font-normal"
                      onChange={(event) => updateSettings({ commitInstructions: event.target.value })} />
                  </label>
                </SettingCard>
              </div>
            )}

            {section === "appearance" && (
              <div className="space-y-4">
                <div className="grid grid-cols-3 gap-3">
                  <ThemePreviewCard
                    mode="system"
                    title="跟随系统"
                    description="自动适配 macOS 外观"
                    selected={settings.theme === "system"}
                    onSelect={() => updateSettings({ theme: "system" })}
                  />
                  <ThemePreviewCard
                    mode="light"
                    title="浅色"
                    description="明亮简洁的日间界面"
                    selected={settings.theme === "light"}
                    onSelect={() => updateSettings({ theme: "light" })}
                  />
                  <ThemePreviewCard
                    mode="dark"
                    title="深色"
                    description="专注低眩光夜间界面"
                    selected={settings.theme === "dark"}
                    onSelect={() => updateSettings({ theme: "dark" })}
                  />
                </div>
              </div>
            )}

            {section === "claude" && (
              <div className="space-y-4">
                <h3 className="pt-4 text-[13px] font-medium text-muted">模型来源</h3>
                <SettingCard>
                  <SettingRow
                    title="当前模型来源"
                    description={
                      activeProfile
                        ? `正在使用自配置「${activeProfile.name}」· ${activeProfile.baseUrl}`
                        : "当前使用官方 claude.ai 登录，未写入第三方配置"
                    }
                    control={
                      <span
                        className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 font-mono text-[11.5px] ${
                          activeProfile
                            ? "bg-warn/15 text-warn"
                            : "bg-ok/15 text-ok"
                        }`}
                      >
                        <span
                          className={`h-1.5 w-1.5 rounded-full ${
                            activeProfile ? "bg-warn" : "bg-ok"
                          }`}
                        />
                        {activeProfile ? activeProfile.name : "官方登录"}
                      </span>
                    }
                  />
                  {activeProfile && (
                    <SettingRow
                      title="映射模型与路由"
                      description={`主模型 ${activeProfile.model} · 路由 ${
                        activeProfile.route === "direct" ? "直连网关" : "家宽出口"
                      }${activeProfile.contextWindow != null ? ` · 上下文 ${formatTokenSetting(activeProfile.contextWindow)}` : ""}${activeProfile.autoCompactWindow != null ? ` · 自动压缩 ${formatTokenSetting(activeProfile.autoCompactWindow)}` : ""}`}
                      control={
                        <button
                          type="button"
                          onClick={() => {
                            setSettingsOpen(false);
                            openProvider("restore");
                          }}
                          className="rounded-[8px] border border-line px-3 py-1.5 text-[12.5px] text-ink transition-colors hover:bg-hover"
                        >
                          恢复官方登录
                        </button>
                      }
                    />
                  )}
                  <SettingRow
                    title="管理模型来源配置"
                    description="新增、编辑、预览 ~/.claude/settings.json 变更或切换自定义端点"
                    control={
                      <button
                        type="button"
                        onClick={() => {
                          setSettingsOpen(false);
                          openProvider();
                        }}
                        className="rounded-[8px] bg-accent px-3.5 py-1.5 text-[12.5px] font-medium text-accent-ink transition-opacity hover:opacity-90"
                      >
                        打开配置管理
                      </button>
                    }
                  />
                </SettingCard>

                {provider && provider.drift.length > 0 && (
                  <div className="flex items-start gap-2.5 rounded-[12px] border border-warn/30 bg-warn/10 px-4 py-3 text-[12.5px] text-warn">
                    <IconAlertCircle size={16} className="mt-0.5 shrink-0" />
                    <div>
                      检测到 <code className="font-mono">~/.claude/settings.json</code> 中的{" "}
                      {provider.drift.join("、")} 与当前配置不一致，建议在配置管理中重新应用或恢复。
                    </div>
                  </div>
                )}
              </div>
            )}

            {section === "claude" && (
              <div className="space-y-4">
                <h3 className="pt-4 text-[13px] font-medium text-muted">网关与状态</h3>
                <SettingCard>
                  <SettingRow
                    title="ClaudeGuard 连接状态"
                    description={
                      !guard
                        ? "正在检测本地守卫服务"
                        : !guard.reachable
                          ? "未检测到运行中的 ClaudeGuard"
                          : guard.gateOpen
                            ? guard.reason ?? "闸门开放，允许启动会话"
                            : guard.reason ?? "闸门关闭，已拦截会话启动"
                    }
                    control={
                      <span
                        className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 font-mono text-[11.5px] ${
                          guard?.canLaunch
                            ? "bg-ok/15 text-ok"
                            : guard?.reachable
                              ? "bg-danger/15 text-danger"
                              : "bg-hover text-muted"
                        }`}
                      >
                        {guard?.canLaunch ? (
                          <IconCheckCircle size={13} />
                        ) : (
                          <IconAlertCircle size={13} />
                        )}
                        {!guard
                          ? "检查中"
                          : !guard.reachable
                            ? "未运行"
                            : guard.gateOpen
                              ? "已放行"
                              : "已关闭"}
                      </span>
                    }
                  />
                  <SettingRow
                    title="出口与租约"
                    description={
                      guard?.reachable
                        ? `出口国家/地区：${guard.exitCountry ?? "--"} · 时区：${guard.timezone ?? "--"}`
                        : "连接 ClaudeGuard 后显示出口与安全租约信息"
                    }
                    control={
                      <span className="font-mono text-[12px] text-muted">
                        {guard?.gateOpen
                          ? `剩余 ${guard.leaseRemainingSec}s / ${guard.leaseDurationSec}s`
                          : "--"}
                      </span>
                    }
                  />
                  <SettingRow
                    title={<span className="whitespace-nowrap">Claude CLI 路径与版本</span>}
                    description={<span className="flex min-w-0 items-center gap-1">
                      <span className="shrink-0">{cliVersion ?? "未检测到版本"} ·</span>
                      <span title={guard?.claudeBin ?? ""} className="flex min-w-0 font-mono">
                        {guard?.claudeBin ? <>
                          <span className="min-w-0 truncate">{guard.claudeBin.slice(0, guard.claudeBin.lastIndexOf("/") + 1)}</span>
                          <span dir="rtl" className="min-w-0 max-w-[50%] shrink truncate">{guard.claudeBin.slice(guard.claudeBin.lastIndexOf("/") + 1)}</span>
                        </> : "等待 ClaudeGuard 报告 CLI 路径"}
                      </span>
                    </span>}
                    control={
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          disabled={refreshingGuard}
                          onClick={() => void handleRefreshGuard()}
                          className="inline-flex items-center gap-1.5 rounded-[8px] border border-line px-2.5 py-1.5 text-[12.5px] text-ink transition-colors hover:bg-hover"
                        >
                          <IconRefresh
                            size={13}
                            className={refreshingGuard ? "animate-spin" : ""}
                          />
                          <span>刷新</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => void bridge.openGuardApp()}
                          className="rounded-[8px] border border-line px-3 py-1.5 text-[12.5px] text-ink transition-colors hover:bg-hover"
                        >
                          打开 ClaudeGuard
                        </button>
                      </div>
                    }
                  />
                </SettingCard>
              </div>
            )}
            {section === "antigravity" && (
              <div className="space-y-4">
                <h3 className="text-[13px] font-medium text-muted">状态</h3>
                <SettingCard>
                  <SettingRow
                    title="安装状态"
                    description={status?.installed === false ? "未找到 agy，请先安装 Antigravity CLI 并完成登录" : undefined}
                    control={
                      <div className="flex items-center gap-3 text-[12px] text-muted">
                        <span>{status ? status.installed ? "已安装" : "未安装" : "检测中"}</span>
                        <button type="button" onClick={() => void refreshHarnessStatus()} className="rounded-md px-2 py-1 text-ink hover:bg-hover">
                          重新检测
                        </button>
                      </div>
                    }
                  />
                  <SettingRow title="版本" control={<span className="font-mono text-[12px] text-muted">{status?.version ?? "--"}</span>} />
                  <SettingRow
                    title="二进制路径"
                    control={<span title={status?.binPath ?? ""} className="block max-w-[280px] truncate font-mono text-[12px] text-muted">{status?.binPath ?? "--"}</span>}
                  />
                  <SettingRow
                    title="登录"
                    control={
                      <div className="flex items-center gap-2 text-[12px] text-muted">
                        <span>在终端运行 agy 完成登录</span>
                        <button
                          type="button"
                          title="复制 agy"
                          aria-label="复制 agy"
                          onClick={() => void navigator.clipboard.writeText("agy")
                            .then(() => useApp.getState().showToast("已复制 agy"))
                            .catch(() => useApp.getState().showToast("复制失败", "error"))}
                          className="rounded-md p-1 text-muted hover:bg-hover hover:text-ink"
                        >
                          <IconCopy size={14} />
                        </button>
                      </div>
                    }
                  />
                </SettingCard>
                <h3 className="text-[13px] font-medium text-muted">新会话默认值</h3>
                <SettingCard>
                  {(catalog?.configOptions.length ?? 0) === 0 ? (
                    <div className="px-4 py-3.5 text-[12px] text-muted">发送第一条 Antigravity 消息后，这里可以设置默认模型与模式</div>
                  ) : (() => {
                    const modelOpt = catalog!.configOptions.find((o) => (o.category ?? o.id) === "model");
                    const selectedModel = modelOpt ? (defaults?.[modelOpt.id] || modelOpt.currentValue) : undefined;
                    const selectedModelChoice = modelOpt?.options.find((o) => o.value === selectedModel);
                    return catalog!.configOptions.map((option) => {
                      const isThought = (option.category ?? option.id) === "thought_level";
                      const isMode = (option.category ?? option.id) === "mode";
                      const choices = isThought
                        ? resolveAcpThoughtChoices({
                            modelValue: selectedModel,
                            modelName: selectedModelChoice?.name,
                            rawThoughtOption: option,
                            modelCapabilities: catalog?.modelCapabilities,
                            thoughtLevelsByModel: catalog?.thoughtLevelsByModel,
                          })
                        : isMode && !option.options.some((item) => item.value === ACP_TURBO_MODE)
                          ? [...option.options, { value: ACP_TURBO_MODE, name: "全放行" }]
                          : option.options;
                      if (isThought && choices.length === 0) return null;
                      const currentDefault = defaults?.[option.id] ?? "";
                      return (
                        <SettingRow
                          key={option.id}
                          title={acpOptionLabel(option)}
                          control={
                            <SettingSelect value={currentDefault} onChange={(value) => setAcpDefault("antigravity", option.id, value || null)}
                              options={[
                                { value: "", label: "跟随 Antigravity 默认" },
                                ...(currentDefault && !choices.some((value) => value.value === currentDefault)
                                  ? [{ value: currentDefault, label: acpOptionValueLabel(option, currentDefault) }] : []),
                                ...choices.map((value) => ({
                                  value: value.value,
                                  label: value.value === ACP_TURBO_MODE
                                    ? "全放行 (Turbo)"
                                    : acpOptionValueLabel(option, value.value),
                                })),
                              ]} />
                          }
                        />
                      );
                    });
                  })()}
                </SettingCard>
                {catalog && <div className="text-[11.5px] text-subtle">模型列表更新于 {relativeTime(catalog.updatedAtMs)}</div>}
                <h3 className="text-[13px] font-medium text-muted">剩余额度</h3>
                <SettingCard><div className="px-4 py-3.5">
                  <div className="mb-2 flex justify-end"><button type="button" title="刷新额度" aria-label="刷新额度" onClick={() => void useApp.getState().refreshHarnessUsage("antigravity", true)} className="rounded-md p-1 text-muted hover:bg-hover hover:text-ink"><IconRefresh size={13} /></button></div>
                  {usage?.windows.length ? <QuotaRows windows={usage.windows} /> : null}
                  {usage?.error ? <div className="text-[12px] text-danger">{usage.error}</div> : !usage ? <div className="text-[12px] text-subtle">打开额度面板后读取</div> : null}
                </div></SettingCard>
                <h3 className="text-[13px] font-medium text-muted">限制</h3>
                <ul className="list-inside list-disc space-y-1 text-[12px] text-muted">
                  {["会话回退：Antigravity 只在自己的终端界面提供 /rewind，没有可供外部界面调用的接口", "分叉只能从会话末尾开始", "侧边聊天中的工具调用如需授权会被自动拒绝", "不使用模型来源配置", "不提供 AI 生成提交信息"].map((item) => <li key={item}>{item}</li>)}
                </ul>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
