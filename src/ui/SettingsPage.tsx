import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { isImeComposing } from "./ime";
import { bridge, type HarnessUpdateCheck, type HarnessUpdateResult, type UiMode } from "../bridge";
import { useApp } from "../app-store";
import {
  activeProviderProfile,
  providerSourceKey,
  resolveCatalogModels,
} from "../provider/model-catalog";
import { relativeTime } from "../format";
import { formatTokenSetting } from "../provider/context-window";
import { HarnessIcon } from "./Icons";
import { BuiltinSkills } from "./BuiltinSkills";
import { HarnessPlugins } from "./HarnessPlugins";
import { pluginProblem } from "../plugins";
import { HARNESSES, isExternalAcp, harnessLabel, ACP_TURBO_MODE, acpOptionLabel, acpOptionValueLabel, type HarnessId } from "../harness";
import {
  acpOptionCategory,
  findAcpConfigOption,
  resolveAcpThoughtChoices,
  resolveEffectiveAcpOptions,
} from "../chat/acp-thought";
import { COMPOSER_WEATHER, type CommitLanguage, type ReviewViewMode, type SettingsSection, type ThemeMode } from "../settings";
import { UI_FONTS, CODE_FONTS, FONT_SIZES, DEFAULT_TYPOGRAPHY, type Typography } from "../typography";
import { ComposerWeather } from "./ComposerWeather";
import { ComposerMascot } from "./ComposerMascot";
import type { MascotCover } from "../mascot/stage";
import {
  IconAlertCircle,
  IconArrowLeft,
  IconCheck,
  IconCheckCircle,
  IconCopy,
  IconFlask,
  IconHarnessAntigravity,
  IconHarnessCodex,
  IconHarnessClaude,
  IconRefresh,
  IconPlus,
  IconMinus,
  IconUndo,
  IconSearch,
  IconList,
  IconSettings,
  IconSparkles,
  IconX,
} from "./Icons";
import { PermissionModeIcon } from "./PermissionModeIcon";
import { PillMenu, type PillOption } from "./PillMenu";
import { SHORTCUTS, shortcutLabel } from "./shortcuts";
import { SettingSelect } from "./SettingSelect";
import { ShortcutEditor } from "./ShortcutEditor";
import { useRouter } from "../router/ledger";
import { MemorySettings } from "../router/MemorySettings";
import { CodexImport } from "./CodexImport";
import { codexMode, confirmCodexFullAccess } from "../codex";
import {
  destination, languages, services, translationModels,
  type TranslationCapabilities, type TranslationService, type TranslationSettings,
} from "../translation/config";
import { QuotaPanel } from "./QuotaPanel";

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
    icon: (active) => <IconSettings size={15} className={active ? "text-ink" : "text-muted"} />,
  },
  {
    id: "tasks",
    label: "全局任务",
    subtitle: "管理 Router 工作区、会话上限与 macOS 提醒",
    keywords: "全局任务 记忆 memory Router 主会话 进程 并发 上限 调度 工作区 密度 紧凑 标准 详细 通知 角标 Dock",
    icon: (active) => <IconList size={15} className={active ? "text-ink" : "text-muted"} />,
  },
  {
    id: "appearance",
    label: "外观",
    subtitle: "设置主题、字体和输入框天气，更改立即生效",
    keywords: "界面字体 界面字号 代码字体 代码字号 字体大小 系统等宽 font size 外观 主题 深色 浅色 跟随系统 对话框 输入框 天气 特效 粒子 动画 下雪 雪花 下雨 阳光 晴天 阴天 云 theme appearance dark light system weather snow rain sunny cloudy " + [...UI_FONTS, ...CODE_FONTS].map(f => f.label).join(" "),
    icon: (active) => <IconSparkles size={15} className={active ? "text-ink" : "text-muted"} />,
  },
  {
    id: "experiments",
    label: "实验性功能",
    subtitle: "体验开发中的功能，使用方式可能随版本调整",
    keywords: "思考过程翻译 翻译服务 目标语言 模型来源 bing google 谷歌 apple 本机 translation experimental",
    icon: (active) => <IconFlask size={15} className={active ? "text-ink" : "text-muted"} />,
  },
  {
    id: "skills",
    label: "技能",
    subtitle: "按运行环境安装内置技能，安装后在 Helm 和终端中均可使用",
    keywords: "技能 skill skills 子代理 子智能体 Antigravity agy Claude Codex 安装 卸载",
    icon: (active) => <IconSparkles size={15} className={active ? "text-ink" : "text-muted"} />,
  },
  {
    id: "harness-plugins",
    label: "运行环境插件",
    subtitle: "接入其他 CLI，管理来源、配置和接口兼容性",
    keywords: "插件 导入 本地 文件夹 Git 更新 CLI ACP adapter plugins harness",
    icon: () => <HarnessIcon id="plugin.settings" size={15} />,
  },
  {
    id: "claude",
    label: "Claude",
    subtitle: "Claude Code CLI、模型来源与接入方式",
    keywords: "AI 提交信息 输出语言 自定义语言 补充要求 commit message 新会话默认值 默认权限模式 默认模型 默认思考强度 回合后提示建议 模型来源 当前模型来源 映射模型 管理模型来源配置 接入 ClaudeGuard Claude CLI 路径与版本 权限 模式 思考 强度 建议 官方 自配置 provider base url api key settings guard default mode model effort prompt suggestion",
    icon: (active) => <IconHarnessClaude size={15} className={active ? "text-ink" : "text-muted"} />,
  },
  {
    id: "codex",
    label: "Codex",
    subtitle: "使用本机 Codex CLI 的登录和网络配置",
    keywords: "历史 导入 会话 额度 登录 模型 权限 自动审批 推理强度 CLI config.toml",
    icon: (active) => <IconHarnessCodex size={15} className={active ? "text-ink" : "text-muted"} />,
  },
  {
    id: "pi",
    label: "Pi",
    subtitle: "通过 pi-acp 使用本机 Pi CLI 和已有登录配置",
    keywords: "pi-acp 模型 思考强度 登录 ACP",
    icon: () => <HarnessIcon id="pi" size={15} />,
  },
  {
    id: "opencode",
    label: "OpenCode",
    subtitle: "使用本机 opencode acp 和已有登录配置",
    keywords: "opencode 模型 思考强度 登录 ACP",
    icon: () => <HarnessIcon id="opencode" size={15} />,
  },
  {
    id: "antigravity",
    label: "Antigravity",
    subtitle: "Antigravity 使用自带的运行环境，网络设置沿用你的终端环境",
    keywords: "状态 安装状态 安装 版本 二进制路径 路径 登录 新会话默认值 模型 模式 思考强度 模型列表更新于 限制 会话回退 分叉 侧边聊天 模型来源配置 额度 AI 生成提交信息 install version login model mode",
    icon: (active) => <IconHarnessAntigravity size={15} className={active ? "text-ink" : "text-muted"} />,
  },
];

function SettingCard({ children }: { children: ReactNode }) {
  return (
    <div className="helm-card divide-y divide-line/70 px-4">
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
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 py-4">
      <div className="min-w-[min(100%,12rem)] flex-1">
        <div className="setting-label text-ink">{title}</div>
        {description && <div className="setting-note mt-0.5">{description}</div>}
      </div>
      <div className="max-w-full shrink-0">{control}</div>
    </div>
  );
}

function TranslationSettingsCard() {
  const settings = useApp(state => state.settings.translation);
  const profiles = useApp(state => state.provider?.profiles);
  const { updateSettings, openProvider } = useApp.getState();
  const [caps, setCaps] = useState<TranslationCapabilities>();
  useEffect(() => {
    void bridge.translationCapabilities().then(setCaps, () => setCaps({ appleAvailable: false }));
  }, []);

  const change = (patch: Partial<TranslationSettings>) => updateSettings({ translation: { ...settings, ...patch } });
  const { enabled, provider, targetLanguage, model } = settings;
  const profile = profiles?.find(p => p.id === settings.profileId);
  const models = translationModels(profile);
  const recipient = destination(settings, profile);
  const custom = provider === "custom";
  const local = provider === "apple";
  const appleHint = caps?.appleReason || "当前系统不支持 Apple 本机翻译";
  const supported = (value: string) => value === "auto" || !caps?.appleLanguages || caps.appleLanguages.includes(value);
  const serviceDescription = local
    ? caps?.appleAvailable === false ? appleHint : "在本机离线翻译，关闭语言包下载窗后会在后台继续下载并在完成后自动生效。"
    : custom ? "独立调用所选模型，不会切换聊天模型。"
    : "无需 API Key，按段落自动翻译（匿名服务高频请求可能受限）。";

  return (
    <SettingCard>
      <SettingRow title="思考过程翻译" description="实时翻译展开的思考内容，可随时查看原文。"
        control={<button type="button" role="switch" aria-label="思考过程翻译" aria-checked={enabled}
          disabled={!caps && !enabled}
          onClick={() => change(!enabled && local && !caps?.appleAvailable
            ? { enabled: true, provider: "bing", approvedDestination: undefined }
            : { enabled: !enabled })}
          className={`flex h-5 w-9 items-center rounded-full transition-colors ${enabled ? "bg-accent" : "bg-subtle"}`}>
          <span className={`h-4 w-4 rounded-full bg-canvas shadow transition-transform ${enabled ? "translate-x-[18px]" : "translate-x-[2px]"}`} />
        </button>} />
      {enabled && <>
        <SettingRow title="翻译服务" description={serviceDescription} control={
          <SettingSelect ariaLabel="翻译服务" value={provider}
            options={Object.entries(services).map(([value, label]) => ({
              value, label, disabled: value === "apple" && !caps?.appleAvailable,
              hint: value === "apple" && !caps?.appleAvailable ? appleHint : undefined,
            }))}
            onChange={value => change({
              provider: value as TranslationService,
              targetLanguage: value === "apple" && !supported(targetLanguage) ? "auto" : targetLanguage,
            })} />
        } />
        {custom && <>
          <SettingRow title="模型来源" description={
            <button type="button" className="text-accent hover:underline" onClick={() => openProvider()}>管理模型来源</button>
          } control={
            <SettingSelect ariaLabel="模型来源" value={profile?.id ?? ""} disabled={!profiles?.length}
              options={[
                ...(!profile ? [{ value: "", label: settings.profileId ? "请重新选择来源" : "请选择模型来源", disabled: true }] : []),
                ...(profiles ?? []).map(p => ({ value: p.id, label: p.name, hint: p.host })),
              ]}
              onChange={id => change({ profileId: id, model: translationModels(profiles?.find(p => p.id === id))[0] })} />
          } />
          {profile && <SettingRow title="翻译模型" description="每次翻译可能产生额外的 API 费用。" control={
            <SettingSelect ariaLabel="翻译模型" value={model && models.includes(model) ? model : "请选择翻译模型"}
              options={models.map(value => ({ value, label: value, hint: value }))}
              onChange={value => change({ model: value })} />
          } />}
        </>}
        <SettingRow title="目标语言" control={
          <SettingSelect ariaLabel="目标语言" value={targetLanguage}
            options={languages.filter(l => !local || supported(l.value))}
            onChange={value => change({ targetLanguage: value as TranslationSettings["targetLanguage"] })} />
        } />
        {!local && recipient && <div className="flex flex-wrap items-center gap-3 py-4">
          <p className="setting-note min-w-48 flex-1 [overflow-wrap:anywhere]">
            自动展开和手动展开的思考内容会发送至{custom ? ` ${profile?.host}` : ` ${services[provider]}`}，可能包含私有代码或对话细节。
            {recipient !== settings.approvedDestination && "确认前不会发送。"}
          </p>
          {recipient !== settings.approvedDestination &&
            <button type="button" onClick={() => change({ approvedDestination: recipient })}
              className="rounded-lg bg-accent px-3 py-1.5 text-ui-sm text-accent-ink">允许发送</button>}
        </div>}
      </>}
    </SettingCard>
  );
}

function HarnessUpdateControls({
  id,
  showVersionLabel,
  checking,
  updating,
  updateInfo,
  result,
  onCheck,
  onUpdate,
}: {
  id: HarnessId;
  showVersionLabel?: boolean;
  checking: boolean;
  updating: boolean;
  updateInfo?: HarnessUpdateCheck;
  result?: HarnessUpdateResult;
  onCheck: (harnesses?: HarnessId[], opts?: { manual?: boolean }) => Promise<HarnessUpdateCheck[]>;
  onUpdate: (
    id: HarnessId,
    options?: { bypassGuard?: boolean; noTimeout?: boolean },
  ) => Promise<HarnessUpdateResult>;
}) {
  const canUpdate = Boolean(updateInfo?.updateAvailable && updateInfo.latestVersion);
  const failed = Boolean(result && !result.success);
  return (
    <>
      {canUpdate && (
        <>
          {showVersionLabel && (
            <span className="font-mono text-[11.5px] text-blue">
              可更新至 {updateInfo?.latestVersion}
            </span>
          )}
          {failed && !updating && result?.canRetryWithoutTimeout && (
            <button
              type="button"
              onClick={() => void onUpdate(id, { noTimeout: true })}
              className="inline-flex items-center gap-1.5 rounded-[7px] bg-blue-soft px-2.5 py-1 text-[12px] font-medium text-blue transition-colors hover:bg-blue/15"
            >
              不限超时下载
            </button>
          )}
          {failed && !updating && result?.canFallbackDirect && (
            <button
              type="button"
              onClick={() => void onUpdate(id, { bypassGuard: true })}
              className="inline-flex items-center gap-1.5 rounded-[7px] bg-blue-soft px-2.5 py-1 text-[12px] font-medium text-blue transition-colors hover:bg-blue/15"
            >
              改用本机网络安装
            </button>
          )}
          <button
            type="button"
            disabled={updating}
            onClick={() => void onUpdate(id)}
            className="inline-flex items-center gap-1.5 rounded-[7px] bg-blue-soft px-2.5 py-1 text-[12px] font-medium text-blue transition-colors hover:bg-blue/15 disabled:opacity-60"
          >
            {updating ? (
              <>
                <span
                  className="spinner !h-2.5 !w-2.5 !border-blue !border-t-transparent"
                  aria-hidden="true"
                />
                <span>更新中…</span>
              </>
            ) : (
              <span>{failed ? "重试" : "更新"}</span>
            )}
          </button>
        </>
      )}
      <button
        type="button"
        disabled={checking || updating}
        onClick={() => void onCheck([id], { manual: true })}
        className="rounded-md px-2 py-1 text-[12px] text-ink transition-colors hover:bg-hover disabled:opacity-50"
      >
        {checking ? "检查中…" : "检查更新"}
      </button>
    </>
  );
}

function FontSettings({ settings, update }: {
  settings: Typography;
  update: (patch: Partial<Typography>) => void;
}) {
  const row = (key: keyof Typography, title: string, description: ReactNode, control: ReactNode) => (
    <SettingRow title={title} description={description} control={
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          title={`恢复默认${title}`}
          aria-label={`恢复默认${title}`}
          disabled={settings[key] === DEFAULT_TYPOGRAPHY[key]}
          onClick={() => update({ [key]: DEFAULT_TYPOGRAPHY[key] })}
          className="grid size-7 place-items-center rounded-lg text-muted hover:bg-hover hover:text-ink"
        >
          <IconUndo size={14} />
        </button>
        {control}
      </div>
    } />
  );

  function size(key: keyof typeof FONT_SIZES, title: string, example: ReactNode) {
    const value = settings[key];
    const { min, max } = FONT_SIZES[key];
    const button = "grid h-full w-9 place-items-center rounded-lg text-muted hover:bg-hover hover:text-ink";
    return row(key, title, example,
      <div role="group" aria-label={title} className="flex h-8 w-[220px] items-center justify-between rounded-lg border border-line-default bg-canvas">
        <button type="button" aria-label={`减小${title}`} disabled={value <= min}
          className={button} onClick={() => update({ [key]: value - 1 })}>
          <IconMinus size={14} />
        </button>
        <output className="text-ui-sm tabular-nums text-ink">{value} px</output>
        <button type="button" aria-label={`增大${title}`} disabled={value >= max}
          className={button} onClick={() => update({ [key]: value + 1 })}>
          <IconPlus size={14} />
        </button>
      </div>,
    );
  }

  return (
    <SettingCard>
      {row("uiFont", "界面字体", "用于消息、菜单和控件",
        <SettingSelect ariaLabel="界面字体" value={settings.uiFont} options={UI_FONTS}
          onChange={value => update({ uiFont: value as Typography["uiFont"] })} />,
      )}
      {size("uiFontSize", "正文 / 界面字号",
        <span className="inline-flex items-baseline gap-2">
          <span className="text-prose text-ink">新会话 · Helm 123</span>
          <span className="text-ui text-subtle">界面控件</span>
        </span>,
      )}
      {row("codeFont", "代码字体", "用于代码块、差异和终端",
        <SettingSelect ariaLabel="代码字体" value={settings.codeFont} options={CODE_FONTS}
          onChange={value => update({ codeFont: value as Typography["codeFont"] })} />,
      )}
      {size("codeFontSize", "代码字号", <code className="text-code">id = "0O1lI"</code>)}
    </SettingCard>
  );
}

function ThemePreviewCard({
  mode,
  title,
  selected,
  onSelect,
}: {
  mode: ThemeMode;
  title: string;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={selected}
      className="group flex flex-col gap-2 text-left"
    >
      {/* Mini UI wireframe preview */}
      <div className={`relative h-20 w-full overflow-hidden rounded-[10px] border p-2.5 transition-colors ${
        selected ? "border-ink/60" : "border-line group-hover:border-line-strong"
      }`}>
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
      <div className="setting-label flex items-center gap-1.5 text-ink">
        <span>{title}</span>
        {selected && <IconCheck size={13} className="text-muted" />}
      </div>
    </button>
  );
}

export function SettingsPage() {
  const settings = useApp((state) => state.settings);
  const routerPath = useRouter(s=>s.prefs.path);
  const routerBusy = useRouter(s=>!!s.busy);
  const lastInit = useApp((state) => state.lastInit);
  const initModelCache = useApp((state) => state.initModelCache);
  const recentModelPrefs = useApp((state) => state.recentModelPrefs);
  const provider = useApp((state) => state.provider);
  const guard = useApp((state) => state.guard);
  const guardEnabled = useApp((state) => state.guardEnabled);
  const switchingGuard = useApp((state) => state.switchingGuard);
  const localClaudeBin = useApp((state) => state.localClaudeBin);
  const authLoggedIn = useApp((state) => state.authLoggedIn);
  const { setGuardEnabled, refreshLocalClaude, showToast } = useApp.getState();
  const cliVersion = useApp((state) => state.cliVersion);
  const plugins = useApp(state => state.plugins);
  const initialSection = useApp((state) => state.settingsSection);
  const [section, setSection] = useState<SettingsSection>(initialSection);
  const [importOpen, setImportOpen] = useState(false);
  const agent = section === "codex" || isExternalAcp(section) ? section : "antigravity";
  const login = { pi: "pi", opencode: "opencode auth login", codex: "codex login", antigravity: "agy" }[agent];
  const status = useApp((state) => state.harnessStatuses[agent]);
  const catalog = useApp((state) => state.harnessCatalog[agent]);
  const antigravityCatalog = useApp((state) => state.harnessCatalog.antigravity);
  const defaults = useApp((state) => state.acpDefaults[agent]);
  const antigravityDefaults = useApp((state) => state.acpDefaults.antigravity);
  const harnessUpdates = useApp((state) => state.harnessUpdates);
  const harnessUpdateChecking = useApp((state) => state.harnessUpdateChecking);
  const harnessUpdating = useApp((state) => state.harnessUpdating);
  const harnessUpdateResults = useApp((state) => state.harnessUpdateResults);
  const { updateSettings, setSettingsOpen, openProvider, refreshGuard, refreshCliVersion, refreshHarnessStatus, setAcpDefault, checkHarnessUpdates, runHarnessUpdate } = useApp.getState();

  const claudeUpdate = harnessUpdates.claude;
  const claudeUpdating = Boolean(harnessUpdating.claude);
  const claudeUpdateResult = harnessUpdateResults.claude;
  const agentUpdate = harnessUpdates[agent];
  const agentUpdating = Boolean(harnessUpdating[agent]);
  const agentUpdateResult = harnessUpdateResults[agent];
  const showAgentUpdate = Boolean(status?.installed && agentUpdate?.updateAvailable && agentUpdate.latestVersion);


  const [search, setSearch] = useState("");
  const [refreshingGuard, setRefreshingGuard] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const mascotCover = useRef<MascotCover | null>(null);
  useEffect(() => {
    contentRef.current?.scrollTo({ top: 0 });
  }, [section]);
  useEffect(() => setSection(initialSection), [initialSection]);
  useEffect(() => {
    if (section === "antigravity" || section === "codex") {
      void useApp.getState().refreshHarnessUsage(section);
      void useApp.getState().refreshHarnessModels(section);
    }
  }, [section]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event) || event.defaultPrevented) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"], dialog[open]')) return;
      if (event.key === "Escape" && !useRouter.getState().setup) setSettingsOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [setSettingsOpen]);

  const activeProfile = activeProviderProfile(provider);
  const sourceKey = providerSourceKey(provider);
  const recentPref = recentModelPrefs[sourceKey];

  const catalogModels = useMemo(
    () => resolveCatalogModels({ lastInit, initModelCache, provider, guardEnabled }),
    [lastInit, initModelCache, provider, guardEnabled],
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

  const resolvedAntigravityOptions = useMemo(
    () =>
      resolveEffectiveAcpOptions({
        harness: "antigravity",
        live: false,
        catalogConfigOptions: antigravityCatalog?.configOptions,
        modelCapabilities: antigravityCatalog?.modelCapabilities,
        defaults: antigravityDefaults,
      }).options,
    [antigravityCatalog?.configOptions, antigravityCatalog?.modelCapabilities, antigravityDefaults],
  );
  const resolvedAcpOptions = useMemo(
    () =>
      agent === "antigravity"
        ? resolvedAntigravityOptions
        : resolveEffectiveAcpOptions({
            harness: agent,
            live: false,
            catalogConfigOptions: catalog?.configOptions,
            modelCapabilities: catalog?.modelCapabilities,
            defaults,
          }).options,
    [agent, resolvedAntigravityOptions, catalog?.configOptions, catalog?.modelCapabilities, defaults],
  );

  const visibleSections = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return SECTIONS;
    const matched = SECTIONS.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.subtitle.toLowerCase().includes(q) ||
        item.keywords.toLowerCase().includes(q) ||
        (item.id === "claude" && (guardEnabled ? "映射模型与路由 网关与状态 ClaudeGuard 连接状态 出口与租约" : "本机 Claude CLI 登录 认证 重新检测").toLowerCase().includes(q)) ||
        (item.id === "general" && SHORTCUTS.some((shortcut) => `${shortcut.description} ${shortcutLabel(shortcut.id, settings.shortcuts)}`.toLowerCase().includes(q))) ||
        (item.id === "antigravity" && resolvedAntigravityOptions.some((option) =>
          `${option.name} ${option.id} ${acpOptionLabel(option)} ${option.options.map((value) => `${value.name} ${value.value}`).join(" ")}`.toLowerCase().includes(q))),
    );
    return matched;
  }, [search, resolvedAntigravityOptions, settings.shortcuts, guardEnabled]);

  useEffect(() => {
    if (visibleSections.length && !visibleSections.some((s) => s.id === section)) {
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
    <main aria-label="设置" className="settings-page flex min-w-0 flex-1 overflow-hidden bg-canvas">
        {/* Left Navigation Sidebar */}
        <div className="flex w-[clamp(210px,23vw,280px)] shrink-0 flex-col border-r border-line bg-desk px-3 pb-3">
          <div data-tauri-drag-region className="h-10 shrink-0" />
          <button
            type="button"
            onClick={() => setSettingsOpen(false)}
            title="返回工作区 (Esc)"
            className="settings-nav-item mb-2 flex h-9 items-center gap-2.5 rounded-[8px] px-2.5 text-left text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            <IconArrowLeft size={15} className="shrink-0" />
            <span>返回工作区</span>
          </button>
          <div className="mb-2.5 flex h-9 items-center rounded-[8px] border border-line-default bg-canvas/70 px-2.5 text-muted focus-within:border-line-strong focus-within:bg-canvas">
            <IconSearch size={13.5} className="shrink-0 text-muted" />
            <input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="搜索设置"
              className="settings-nav-item min-w-0 flex-1 bg-transparent pl-2 text-ink outline-none placeholder:text-muted"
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
            {!visibleSections.length && <p className="setting-note px-3">没有匹配的设置</p>}
            {visibleSections.map((item, index) => {
              const active = item.id === section;
              const harnessGroup = item.id === "harness-plugins" || isExternalAcp(item.id) || item.id === "claude" || item.id === "codex" || item.id === "antigravity";
              const previous = visibleSections[index - 1];
              const previousHarness = previous && (previous.id === "harness-plugins" || isExternalAcp(previous.id) || previous.id === "claude" || previous.id === "codex" || previous.id === "antigravity");
              return (
                <div key={item.id}>
                  {(!previous || harnessGroup !== previousHarness) && (
                    <div className="settings-nav-group px-2.5 pb-1 pt-3">
                      {harnessGroup ? "运行环境" : "设置"}
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={() => setSection(item.id)}
                    className={`settings-nav-item flex h-9 w-full items-center gap-2.5 rounded-[8px] px-2.5 text-left transition-colors ${
                      active
                        ? "bg-active text-ink"
                        : "text-muted hover:bg-hover hover:text-ink"
                    }`}
                  >
                    {item.icon(active)}
                    <span className="truncate">{item.label}</span>
                    {item.id === "harness-plugins" && plugins.some(pluginProblem) &&
                      <IconAlertCircle className="ml-auto text-warn" size={14} />}
                  </button>
                </div>
              );
            })}
          </nav>

          <div className="flex items-center gap-2 px-2.5 pt-2 text-ui-xs text-subtle">
            <IconSettings size={13} />
            <span>Helm · v0.1.0</span>
          </div>
        </div>

        {/* Right Content Area */}
        <div className="flex min-w-0 flex-1 flex-col bg-canvas">
          <div data-tauri-drag-region className="h-10 shrink-0" />
          <div ref={contentRef} className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-[800px] px-6 pb-12 pt-7 min-[900px]:px-10">
          <div className="pb-9">
            <h2 className="settings-title text-ink">
              {activeMeta.label}
            </h2>
            <p className="setting-note mt-1.5">{activeMeta.subtitle}</p>
          </div>

          <div className="settings-sections">
            {section === "skills" && <BuiltinSkills />}
            {section === "harness-plugins" && <HarnessPlugins onBuiltin={id => { setSearch(""); setSection(id); }} />}
            {section === "experiments" && <TranslationSettingsCard />}
            {section === "general" && (
              <div>
                <SettingCard>
                  <SettingRow
                    title="默认运行环境"
                    description="新建会话时使用的运行环境"
                    control={
                      <div className="seg-track flex flex-wrap p-0.5">
                        {[{ value: "recent" as const, label: "跟随最近" }, ...HARNESSES.map(h => ({ value: h.id, label: h.label }))].map((option) => (
                          <button key={option.value} type="button" onClick={() => updateSettings({ defaultHarness: option.value })}
                            className={`rounded-[6px] px-2.5 py-1 text-ui transition-colors ${settings.defaultHarness === option.value ? "seg-thumb text-ink" : "text-muted hover:text-ink"}`}>
                            {option.label}
                          </button>
                        ))}
                      </div>
                    }
                  />
                  <SettingRow
                    title="Git 改动展示模式"
                    description="按 Git 仓库分组并支持提交操作，或切换为纯文件手风琴 Diff 列表"
                    control={
                      <div className="seg-track flex flex-wrap p-0.5">
                        {([
                          { value: "repo", label: "Git 仓库" },
                          { value: "files", label: "简洁文件" },
                        ] as { value: ReviewViewMode; label: string }[]).map((option) => (
                          <button
                            key={option.value}
                            type="button"
                            onClick={() => updateSettings({ reviewViewMode: option.value })}
                            className={`rounded-[6px] px-2.5 py-1 text-ui transition-colors ${
                              settings.reviewViewMode === option.value
                                ? "seg-thumb text-ink"
                                : "text-muted hover:text-ink"
                            }`}
                          >
                            {option.label}
                          </button>
                        ))}
                      </div>
                    }
                  />
                </SettingCard>
                <h3 className="flex items-center justify-between text-ink">
                  <span>快捷键</span>
                  {Object.keys(settings.shortcuts).length > 0 && (
                    <button
                      type="button"
                      onClick={() => updateSettings({ shortcuts: {} })}
                      className="rounded-md px-2 py-0.5 text-ui-sm font-normal text-muted transition-colors hover:bg-hover hover:text-ink"
                    >
                      恢复全部默认
                    </button>
                  )}
                </h3>
                <SettingCard>
                  <ShortcutEditor />
                </SettingCard>
              </div>
            )}

            {section === "claude" && (
              <div>
                <h3 className="text-ink">新会话默认值</h3>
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
                  <div className="py-3">
                    <div className="setting-label text-ink">默认思考强度</div>
                    <div className="setting-note mt-0.5">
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
                <h3 className="text-ink">AI 提交信息</h3>
                <SettingCard>
                  <SettingRow title="输出语言" description="自动模式参考最近提交的标题，无历史时使用 Helm 界面语言"
                    control={<SettingSelect value={settings.commitLanguage}
                      options={[{ value: "auto", label: "自动" }, { value: "zh", label: "简体中文" }, { value: "en", label: "英文" }, { value: "custom", label: "自定义" }]}
                      onChange={(value) => updateSettings({ commitLanguage: value as CommitLanguage })} />} />
                  {settings.commitLanguage === "custom" && <SettingRow title="自定义语言" description="留空时使用自动模式"
                    control={<input aria-label="自定义语言" placeholder="例如：繁體中文" value={settings.commitCustomLanguage}
                      className="rounded-lg border border-line bg-canvas px-3 py-2 text-sm text-ink"
                      onChange={(event) => updateSettings({ commitCustomLanguage: event.target.value })} />} />}
                  <label className="setting-label block py-3 text-ink">补充要求
                    <textarea value={settings.commitInstructions} rows={2} placeholder="例如：正文说明用户可见的影响"
                      className="mt-2 block w-full rounded-lg border border-line bg-canvas px-3 py-2 text-sm font-normal"
                      onChange={(event) => updateSettings({ commitInstructions: event.target.value })} />
                  </label>
                </SettingCard>
              </div>
            )}

            {section === "tasks" && (
              <div>
                <SettingCard>
                  <SettingRow title="普通主会话进程上限" description="手动创建和 Router 派发的会话共用。Router 按需另占 1 个名额。"
                    control={<input type="number" min={1} step={1} aria-label="普通主会话进程上限"
                      className="w-20 rounded-lg border border-line bg-canvas px-2 py-1.5 text-sm"
                      defaultValue={settings.maxLiveProcesses} onChange={e=>{
                        const n=e.currentTarget.valueAsNumber;
                        if(Number.isSafeInteger(n) && n>0) updateSettings({maxLiveProcesses:n});
                      }} onBlur={e=>{e.currentTarget.value=String(useApp.getState().settings.maxLiveProcesses);}}/>}/>
                  <SettingRow title="Router 专属工作区"
                    description={<span className="break-all">{routerPath||"首次使用前选择位置，调度工具仅对 Router 开放"}</span>}
                    control={<button disabled={routerBusy} onClick={()=>useRouter.setState({setup:true})}
                      className="rounded-lg px-2.5 py-1.5 text-[13px] text-blue hover:bg-hover disabled:opacity-50">{routerPath?"重新选择":"设置工作区"}</button>}/>
                  <MemorySettings />
                  <SettingRow title="显示密度" control={<SettingSelect value={settings.taskDensity}
                    options={[{value:"compact",label:"紧凑"},{value:"standard",label:"标准"},{value:"detailed",label:"详细"}]}
                    onChange={value=>updateSettings({taskDensity:value as typeof settings.taskDensity})} />} />
                </SettingCard>
                <h3 className="text-ink">系统通知</h3>
                <SettingCard>
                  {([["taskPending","需要审批或回答"],["taskErrors","任务执行异常"],["taskDone","任务执行完成"],
                    ["taskBackground","仅在 Helm 位于后台时通知"],["taskBadge","显示 Dock 待处理角标"]] as const).map(([key,title])=>
                    <SettingRow key={key} title={title} control={<button type="button" aria-label={title} role="switch"
                      aria-checked={settings[key]} onClick={()=>updateSettings({[key]:!settings[key]})}
                      className={`flex h-5 w-9 items-center rounded-full transition-colors ${settings[key]?"bg-accent":"bg-subtle"}`}>
                      <span className={`h-4 w-4 rounded-full bg-canvas shadow transition-transform ${settings[key]?"translate-x-[18px]":"translate-x-[2px]"}`} />
                    </button>} />)}
                </SettingCard>
              </div>
            )}

            {section === "appearance" && (
              <div>
                <div className="grid grid-cols-3 gap-3">
                  <ThemePreviewCard
                    mode="system"
                    title="跟随系统"
                    selected={settings.theme === "system"}
                    onSelect={() => updateSettings({ theme: "system" })}
                  />
                  <ThemePreviewCard
                    mode="light"
                    title="浅色"
                    selected={settings.theme === "light"}
                    onSelect={() => updateSettings({ theme: "light" })}
                  />
                  <ThemePreviewCard
                    mode="dark"
                    title="深色"
                    selected={settings.theme === "dark"}
                    onSelect={() => updateSettings({ theme: "dark" })}
                  />
                </div>
                <FontSettings settings={settings} update={updateSettings} />
                <SettingCard>
                  <SettingRow
                    title="输入框天气"
                    control={
                      <div role="group" aria-label="输入框天气" className="seg-track flex flex-wrap p-0.5">
                        {COMPOSER_WEATHER.map(({ value, label }) => (
                          <button
                            key={value}
                            type="button"
                            aria-pressed={settings.composerWeather === value}
                            onClick={() => updateSettings({ composerWeather: value })}
                            className={`rounded-[6px] px-2.5 py-1 text-ui-sm transition-colors ${
                              settings.composerWeather === value
                                ? "seg-thumb text-ink"
                                : "text-muted hover:text-ink"
                            }`}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    }
                  />
                  <SettingRow
                    title="输入框桌宠"
                    description="站在输入框上沿，随天气换装，切换运行环境时换班"
                    control={
                      <button
                        type="button"
                        role="switch"
                        aria-checked={settings.composerMascot}
                        onClick={() => updateSettings({ composerMascot: !settings.composerMascot })}
                        className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors ${
                          settings.composerMascot ? "border-blue bg-blue" : "border-line-strong bg-hover"
                        }`}
                      >
                        <span
                          className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform ${
                            settings.composerMascot ? "translate-x-[18px]" : "translate-x-[2px]"
                          }`}
                        />
                      </button>
                    }
                  />
                  <div aria-hidden="true" className="overflow-hidden rounded-b-[12px] bg-canvas px-8 pb-5 pt-24">
                    <div className="composer-card relative isolate flex h-14 items-center justify-between px-4">
                      <ComposerWeather preview cover={mascotCover} />
                      <ComposerMascot preview cover={mascotCover} />
                      <div className="h-1.5 w-1/3 rounded-full bg-ink/10" />
                      <span className="size-5 rounded-full bg-ink/25" />
                    </div>
                  </div>
                </SettingCard>
              </div>
            )}

            {section === "claude" && (
              <div>
                <h3 className="text-ink">模型来源</h3>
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
                      title={guardEnabled ? "映射模型与路由" : "映射模型"}
                      description={`主模型 ${activeProfile.model}${guardEnabled ? ` · 路由 ${activeProfile.route === "direct" ? "直连网关" : "家宽出口"}` : ""}${activeProfile.contextWindow != null ? ` · 上下文 ${formatTokenSetting(activeProfile.contextWindow)}` : ""}${activeProfile.autoCompactWindow != null ? ` · 自动压缩 ${formatTokenSetting(activeProfile.autoCompactWindow)}` : ""}`}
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
                    description="新增、编辑、预览当前 Claude 配置目录下的 settings.json 变更或切换自定义端点"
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
                      检测到当前 Claude 配置目录下的 <code className="font-mono">settings.json</code> 中的{" "}
                      {provider.drift.join("、")} 与当前配置不一致，建议在配置管理中重新应用或恢复。
                    </div>
                  </div>
                )}
              </div>
            )}

            {section === "claude" && (
              <div>
                <h3 className="text-ink">CLI 接入</h3>
                <SettingCard>
                  <SettingRow
                    title="接入 ClaudeGuard"
                    description={guardEnabled ? "Claude 会话须经网关放行" : "使用本机 Claude Code CLI 及终端环境"}
                    control={
                      <button
                        type="button"
                        role="switch"
                        aria-label="接入 ClaudeGuard"
                        aria-checked={guardEnabled === true}
                        disabled={guardEnabled === null || switchingGuard}
                        onClick={() => void setGuardEnabled(!guardEnabled)}
                        className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors disabled:opacity-50 ${
                          guardEnabled ? "border-blue bg-blue" : "border-line-strong bg-hover"
                        }`}
                      >
                        <span className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform ${
                          guardEnabled ? "translate-x-[18px]" : "translate-x-[2px]"
                        }`} />
                      </button>
                    }
                  />
                  {guardEnabled === false && (
                    <SettingRow
                      title="本机 Claude CLI"
                      description={
                        <div className="space-y-1">
                          <div>
                            {localClaudeBin
                              ? <span title={localClaudeBin} className="break-all">{cliVersion ?? "未能读取版本"} · {localClaudeBin}</span>
                              : localClaudeBin === null ? "未检测到 Claude Code CLI，请先安装 claude" : "正在检测 CLI"}
                          </div>
                          {claudeUpdateResult && !claudeUpdateResult.success && (
                            <div className="text-[12px] text-danger" title={claudeUpdateResult.message ?? undefined}>
                              {claudeUpdateResult.message || "更新失败"}
                            </div>
                          )}
                        </div>
                      }
                      control={
                        <div className="flex flex-wrap items-center justify-end gap-2 text-[12px] text-muted">
                          {localClaudeBin && <span>{authLoggedIn === true ? "已认证" : authLoggedIn === false ? "未登录" : "认证状态待确认"}</span>}
                          {localClaudeBin && authLoggedIn === false && (
                            <button type="button" className="rounded-md px-2 py-1 text-ink hover:bg-hover"
                              onClick={() => void bridge.claudeLoginTerminal("").catch((error: { message?: string }) => {
                                showToast(error.message ?? String(error), "warn");
                              })}>在终端中登录</button>
                          )}
                          <HarnessUpdateControls
                            id="claude"
                            showVersionLabel
                            checking={harnessUpdateChecking}
                            updating={claudeUpdating}
                            updateInfo={claudeUpdate}
                            result={claudeUpdateResult}
                            onCheck={checkHarnessUpdates}
                            onUpdate={runHarnessUpdate}
                          />
                          <button type="button" className="rounded-md px-2 py-1 text-ink hover:bg-hover"
                            onClick={() => void refreshLocalClaude()}>重新检测</button>
                        </div>
                      }
                    />
                  )}
                </SettingCard>
              </div>
            )}
            {section === "claude" && guardEnabled && (
              <div>
                <h3 className="text-ink">网关与状态</h3>
                <SettingCard>
                  <SettingRow
                    title="ClaudeGuard 连接状态"
                    description={
                      !guard
                        ? "正在检测本地守卫服务"
                        : !guard.reachable
                          ? guard.gateCode?.startsWith("guard_") ? guard.reason ?? "未检测到运行中的 ClaudeGuard" : "未检测到运行中的 ClaudeGuard"
                          : guard.gateOpen && !guard.canLaunch
                            ? guard.reason ?? "闸门已开放，但暂时无法启动 Claude"
                            : guard.gateOpen
                              ? guard.reason ?? "闸门开放，允许启动会话"
                              : guard.reason ?? "闸门关闭，已拦截会话启动"
                    }
                    control={
                      <span
                        className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 font-mono text-[11.5px] ${
                          guard?.canLaunch
                            ? "bg-ok/15 text-ok"
                            : guard?.reachable && guard.gateOpen
                              ? "bg-warn/15 text-warn"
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
                            : guard.gateOpen && !guard.canLaunch
                              ? "需处理"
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
                    description={
                      <div className="space-y-1">
                        <span className="flex min-w-0 items-center gap-1">
                          <span className="shrink-0">{cliVersion ?? "未检测到版本"} ·</span>
                          <span title={guard?.claudeBin ?? ""} className="flex min-w-0 font-mono">
                            {guard?.claudeBin ? <>
                              <span className="min-w-0 truncate">{guard.claudeBin.slice(0, guard.claudeBin.lastIndexOf("/") + 1)}</span>
                              <span dir="rtl" className="min-w-0 max-w-[50%] shrink truncate">{guard.claudeBin.slice(guard.claudeBin.lastIndexOf("/") + 1)}</span>
                            </> : "等待 ClaudeGuard 报告 CLI 路径"}
                          </span>
                        </span>
                        {claudeUpdateResult && !claudeUpdateResult.success && (
                          <div className="text-[12px] text-danger" title={claudeUpdateResult.message ?? undefined}>
                            {claudeUpdateResult.message || "更新失败"}
                          </div>
                        )}
                      </div>
                    }
                    control={
                      <div className="flex flex-wrap items-center justify-end gap-2">
                        <HarnessUpdateControls
                          id="claude"
                          showVersionLabel
                          checking={harnessUpdateChecking}
                          updating={claudeUpdating}
                          updateInfo={claudeUpdate}
                          result={claudeUpdateResult}
                          onCheck={checkHarnessUpdates}
                          onUpdate={runHarnessUpdate}
                        />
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
                          onClick={() => void bridge.openGuardApp().catch((error: { message?: string }) => showToast(error.message ?? String(error), "warn"))}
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
            {(section === "antigravity" || section === "codex" || isExternalAcp(section)) && (
              <div>
                <h3 className="text-ink">状态</h3>
                <SettingCard>
                  <SettingRow
                    title="安装状态"
                    description={status?.installed === false ? agent === "pi" ? "需要 Pi CLI 和 pi-acp 适配器" : agent === "opencode" ? "请先安装 OpenCode CLI" : agent === "codex" ? "未找到 codex，请先安装 Codex CLI" : "未找到 agy，请先安装 Antigravity CLI 并完成登录" : undefined}
                    control={
                      <div className="flex items-center gap-3 text-[12px] text-muted">
                        <span>{status ? status.installed ? "已安装" : "未安装" : "检测中"}</span>
                        <button type="button" onClick={() => void refreshHarnessStatus()} className="rounded-md px-2 py-1 text-ink hover:bg-hover">
                          重新检测
                        </button>
                      </div>
                    }
                  />
                  <SettingRow
                    title="版本"
                    description={
                      agentUpdateResult && !agentUpdateResult.success ? (
                        <span className="text-danger" title={agentUpdateResult.message ?? undefined}>
                          {agentUpdateResult.message || "更新失败"}
                        </span>
                      ) : undefined
                    }
                    control={
                      <div className="flex flex-wrap items-center justify-end gap-2">
                        <span className="font-mono text-[12px] text-muted">
                          {status?.version ?? "--"}
                          {showAgentUpdate && (
                            <span className="ml-1.5 font-mono text-blue">
                              → {agentUpdate?.latestVersion}
                            </span>
                          )}
                        </span>
                        {status?.installed && (
                          <HarnessUpdateControls
                            id={agent}
                            checking={harnessUpdateChecking}
                            updating={agentUpdating}
                            updateInfo={agentUpdate}
                            result={agentUpdateResult}
                            onCheck={checkHarnessUpdates}
                            onUpdate={runHarnessUpdate}
                          />
                        )}
                      </div>
                    }
                  />
                  <SettingRow
                    title="二进制路径"
                    control={<span title={status?.binPath ?? ""} className="block max-w-[280px] truncate font-mono text-[12px] text-muted">{status?.binPath ?? "--"}</span>}
                  />
                  <SettingRow
                    title="登录"
                    control={
                      <div className="flex items-center gap-2 text-[12px] text-muted">
                        <span>在终端运行 {login} 完成登录</span>
                        <button
                          type="button"
                          title={`复制 ${login}`}
                          aria-label={`复制 ${login}`}
                          onClick={() => void navigator.clipboard.writeText(login)
                            .then(() => useApp.getState().showToast(`已复制 ${login}`))
                            .catch(() => useApp.getState().showToast("复制失败", "error"))}
                          className="rounded-md p-1 text-muted hover:bg-hover hover:text-ink"
                        >
                          <IconCopy size={14} />
                        </button>
                      </div>
                    }
                  />
                </SettingCard>
                {agent === "codex" && (
                  <SettingCard>
                    <SettingRow title="历史会话" description="从本机 Codex CLI 和桌面端选择对话。归档仅在 Helm 生效。"
                      control={<button disabled={!status?.installed} onClick={() => setImportOpen(true)} className="rounded-lg border border-line px-3 py-1.5 text-[12px] hover:bg-hover disabled:opacity-50">导入历史会话</button>} />
                    {importOpen && <CodexImport close={() => setImportOpen(false)} />}
                  </SettingCard>
                )}
                <h3 className="text-ink">新会话默认值</h3>
                <SettingCard>
                  {agent === "codex" && <SettingRow title="权限" description={codexMode.options.find(o => o.value === (defaults?.mode ?? "review"))?.description}
                    control={<SettingSelect value={defaults?.mode ?? "review"} options={codexMode.options.map(o => ({value:o.value,label:o.name}))}
                      onChange={async value => {
                        if (value === "full" && !await confirmCodexFullAccess(true)) return;
                        setAcpDefault("codex", "mode", value);
                      }} />} />}
                  {resolvedAcpOptions.length === 0 ? (
                    <div className="setting-note py-3">{agent === "codex" ? "等待 Codex 返回模型列表" : ("首次连接 " + harnessLabel(agent) + " 后可以设置默认选项")}</div>
                  ) : (() => {
                    const modelOpt = findAcpConfigOption(resolvedAcpOptions, "model");
                    const hasModeOpt = Boolean(findAcpConfigOption(resolvedAcpOptions, "mode"));
                    const selectedModel = modelOpt ? (defaults?.[modelOpt.id] || modelOpt.currentValue) : undefined;
                    const selectedModelChoice = modelOpt?.options.find((o) => o.value === selectedModel);
                    return (
                      <>
                        {resolvedAcpOptions.map((option) => {
                          const category = acpOptionCategory(option);
                          const isThought = category === "thought_level";
                          const isMode = category === "mode";
                          if ((isMode || option.id === "collaboration") && agent === "codex") return null;
                          const choices = isThought
                            ? resolveAcpThoughtChoices({
                                modelValue: selectedModel,
                                modelName: selectedModelChoice?.name,
                                rawThoughtOption: option,
                                modelCapabilities: catalog?.modelCapabilities,
                                thoughtLevelsByModel: catalog?.thoughtLevelsByModel,
                              })
                            : agent === "antigravity" && isMode && !option.options.some((item) => item.value === ACP_TURBO_MODE)
                              ? [...option.options, { value: ACP_TURBO_MODE, name: "全放行" }]
                              : option.options;
                          if (isThought && choices.length === 0) return null;
                          const currentDefault = defaults?.[option.id] ?? "";
                          return (
                            <SettingRow
                              key={option.id}
                              title={acpOptionLabel(option)}
                              control={
                                <SettingSelect value={currentDefault} onChange={(value) => setAcpDefault(agent, option.id, value || null)}
                                  options={[
                                    { value: "", label: "跟随 " + harnessLabel(agent) + " 默认" },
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
                        })}
                        {agent === "antigravity" && !hasModeOpt && (
                          <div className="setting-note py-2.5">发送第一条 Antigravity 消息后，这里可额外设置默认模式</div>
                        )}
                      </>
                    );
                  })()}
                </SettingCard>
                {catalog && <div className="text-[11.5px] text-subtle">模型列表更新于 {relativeTime(catalog.updatedAtMs)}</div>}
                {!isExternalAcp(agent) && <><h3 className="text-ink">剩余额度</h3>
                <SettingCard><div className="py-3">
                  <QuotaPanel harness={agent} title={false} />
                </div></SettingCard></>}
                <h3 className="text-ink">限制</h3>
                <ul className="list-inside list-disc space-y-1 text-[12px] text-muted">
                  {(isExternalAcp(agent) ? [
                    "模型和思考强度以当前 ACP 会话返回的选项为准，暂不提供账户额度。",
                    "侧边分叉和已移除的会话可能仍保存在 CLI 中。",
                    agent === "pi" ? "Pi 原生工具可能直接执行。请只在可信项目中使用，授权提示取决于 Pi 扩展。" : "请在 OpenCode 中配置工具权限。",
                  ] : agent === "codex" ? ["侧边聊天是临时分叉，关闭后不保留，需要手动批准的工具请求会被拒绝", "支持按已结束的轮次分叉，撤回仅适用于持久化分页会话，不回滚文件", "不使用 Claude 的模型来源和提交信息生成"] : ["会话回退：Antigravity 只在自己的终端界面提供 /rewind，没有可供外部界面调用的接口", "按轮次分叉需要 1.5.28 或更高版本并返回消息 ID", "侧边聊天中的工具调用如需授权会被自动拒绝", "不使用模型来源配置", "不提供 AI 生成提交信息"]).map((item) => <li key={item}>{item}</li>)}
                </ul>
              </div>
            )}
          </div>
          </div>
          </div>
        </div>
    </main>
  );
}
