import { msg, useUiLanguage, languagePreference, setLanguagePreference, type LanguagePreference } from "../locale";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { version as previewVersion } from "../../package.json";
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
import { HoverHighlight, SelectionThumb } from "./SelectionMotion";
import { BuiltinSkills } from "./BuiltinSkills";
import { HarnessPlugins } from "./HarnessPlugins";
import { pluginProblem } from "../plugins";
import { HARNESSES, isExternalAcp, harnessLabel, ACP_TURBO_MODE, acpOptionLabel, acpOptionValueLabel, acpOptionValueDescription, type HarnessId } from "../harness";
import {
  acpOptionCategory,
  findAcpConfigOption,
  resolveAcpThoughtChoices,
  resolveEffectiveAcpOptions,
} from "../chat/acp-thought";
import { SidebarLayoutPicker } from "./SidebarLayoutPicker";
import { COMPOSER_WEATHER, THEMES, getHarnessCatalogEntry, type CommitHarness, type CommitLanguage, type ProcessOpenPosition, type ReviewViewMode, type SettingsSection, type ThemeMode } from "../settings";
import { UI_FONTS, CODE_FONTS, FONT_SIZES, DEFAULT_TYPOGRAPHY, type Typography } from "../typography";
import { ComposerWeather } from "./ComposerWeather";
import { ComposerMascot } from "./ComposerMascot";
import type { MascotCover } from "../mascot/stage";
import {
  HarnessIcon,
  IconAlertCircle,
  IconAppearance,
  IconKeyboard,
  IconGlass,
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
  IconTasks,
  IconSettings,
  IconSparkles,
  IconX,
} from "./Icons";
import { acpModePresentation, PermissionModeIcon } from "./PermissionModeIcon";
import { PillMenu, type PillOption } from "./PillMenu";
import { SHORTCUTS, shortcutLabel } from "./shortcuts";
import { SettingSelect } from "./SettingSelect";
import { ShortcutEditor } from "./ShortcutEditor";
import { useRouter } from "../router/ledger";
import { MemorySettings } from "../router/MemorySettings";
import { CodexImport } from "./CodexImport";
import { KimiImport } from "./KimiImport";
import { codexMode, confirmCodexFullAccess } from "../codex";
import {
  destination, languages, services, translationModels,
  type TranslationCapabilities, type TranslationService, type TranslationSettings,
} from "../translation/config";
import { QuotaPanel } from "./QuotaPanel";

const FOCUS_RING =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue/60";

function SettingSwitch({
  checked,
  disabled,
  ariaLabel,
  title,
  onToggle,
}: {
  checked: boolean;
  disabled?: boolean;
  ariaLabel: string;
  title?: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-label={ariaLabel}
      aria-checked={checked}
      disabled={disabled}
      title={title}
      onClick={onToggle}
      className={`setting-switch ${FOCUS_RING} disabled:cursor-not-allowed disabled:opacity-45`}
    >
      <span aria-hidden="true" />
    </button>
  );
}

function SettingCard({ children }: { children: ReactNode }) {
  return (
    <div className="helm-card setting-card divide-y divide-line">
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
    <div className="setting-row flex flex-wrap items-center justify-between gap-x-5 gap-y-3">
      <div className="min-w-[min(100%,10rem)] flex-1">
        <div className="setting-label text-ink">{title}</div>
        {description && (
          <div className="setting-note mt-1 break-words [overflow-wrap:anywhere]">{description}</div>
        )}
      </div>
      <div className="max-w-full shrink-0">{control}</div>
    </div>
  );
}

export function evaluatePositiveIntegerDraft(raw: string):
  | { kind: "empty" }
  | { kind: "invalid" }
  | { kind: "valid"; value: number } {
  const trimmed = raw.trim();
  if (trimmed === "") return { kind: "empty" };
  if (!/^\d+$/.test(trimmed)) return { kind: "invalid" };
  const n = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(n) || n <= 0) return { kind: "invalid" };
  return { kind: "valid", value: n };
}

function formatActionError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (
    error &&
    typeof error === "object" &&
    "message" in error &&
    typeof (error as { message?: unknown }).message === "string"
  ) {
    return (error as { message: string }).message;
  }
  return String(error);
}

export async function runRefreshGuard(deps: {
  refreshGuard: () => Promise<void>;
  refreshCliVersion: () => Promise<void>;
  getGuard: () => unknown;
  showToast: (text: string, level?: "info" | "warn" | "error") => void;
}): Promise<boolean> {
  try {
    await deps.refreshGuard();
    await deps.refreshCliVersion();
    if (deps.getGuard() == null) {
      deps.showToast(msg("未检测到运行中的 ClaudeGuard"), "warn");
      return false;
    }
    deps.showToast(msg("已刷新网关与 CLI 状态"), "info");
    return true;
  } catch (error) {
    deps.showToast(formatActionError(error), "warn");
    return false;
  }
}

export async function runDetectLocalClaude(deps: {
  refreshLocalClaude: () => Promise<void>;
  getToast: () => { id: number; level: "info" | "warn" | "error" } | null | undefined;
  showToast: (text: string, level?: "info" | "warn" | "error") => void;
}): Promise<boolean> {
  const prevToastId = deps.getToast()?.id ?? null;
  try {
    await deps.refreshLocalClaude();
    const nextToast = deps.getToast();
    if (nextToast && nextToast.id !== prevToastId && nextToast.level !== "info") {
      return false;
    }
    deps.showToast(msg("已完成本机 Claude CLI 检测"), "info");
    return true;
  } catch (error) {
    deps.showToast(
      msg("无法检测 Claude Code CLI：{error}", { error: formatActionError(error) }),
      "warn",
    );
    return false;
  }
}

export async function runDetectHarness(deps: {
  agent: HarnessId;
  refreshHarnessStatus: () => Promise<void>;
  getStatus: (agent: HarnessId) => unknown;
  showToast: (text: string, level?: "info" | "warn" | "error") => void;
}): Promise<boolean> {
  const prevStatus = deps.getStatus(deps.agent);
  try {
    await deps.refreshHarnessStatus();
    const nextStatus = deps.getStatus(deps.agent);
    if (!nextStatus || nextStatus === prevStatus) {
      return false;
    }
    deps.showToast(msg("已完成运行环境检测"), "info");
    return true;
  } catch (error) {
    deps.showToast(formatActionError(error), "error");
    return false;
  }
}

function PositiveIntegerControl({
  label,
  value,
  onCommit,
}: {
  label: string;
  value: number;
  onCommit: (next: number) => void;
}) {
  const [draft, setDraft] = useState(() => String(value));
  const [invalid, setInvalid] = useState(false);
  const [saved, setSaved] = useState(false);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setDraft(String(value));
    setInvalid(false);
  }, [value]);

  useEffect(() => {
    return () => {
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    };
  }, []);

  const showSaved = () => {
    setSaved(true);
    if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    savedTimerRef.current = setTimeout(() => setSaved(false), 1800);
  };

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex items-center gap-2">
        {saved && !invalid && (
          <span role="status" className="text-ui-xs text-ok">
            {msg("已保存")}
          </span>
        )}
        <input
          type="number"
          min={1}
          step={1}
          aria-label={label}
          aria-invalid={invalid || undefined}
          value={draft}
          className={`w-20 rounded-lg border bg-canvas px-2 py-1.5 text-sm text-ink transition-colors ${FOCUS_RING} ${
            invalid ? "border-danger" : "border-line"
          }`}
          onChange={(e) => {
            const raw = e.currentTarget.value;
            setDraft(raw);
            const parsed = evaluatePositiveIntegerDraft(raw);
            if (parsed.kind === "empty") {
              setInvalid(false);
              setSaved(false);
              return;
            }
            if (parsed.kind === "invalid") {
              setInvalid(true);
              setSaved(false);
              return;
            }
            setInvalid(false);
            if (parsed.value !== value) {
              onCommit(parsed.value);
              showSaved();
            }
          }}
          onBlur={() => {
            if (invalid || draft.trim() === "") {
              setDraft(String(value));
              setInvalid(false);
            }
          }}
        />
      </div>
      {invalid && (
        <span role="alert" className="text-ui-xs text-danger">
          {msg("请输入大于 0 的整数")}
        </span>
      )}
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
  const { enabled, planEnabled, provider, targetLanguage, model } = settings;
  const anyEnabled = enabled || planEnabled;
  const profile = profiles?.find(p => p.id === settings.profileId);
  const models = translationModels(profile);
  const recipient = destination(settings, profile);
  const custom = provider === "custom";
  const local = provider === "apple";
  const appleHint = caps?.appleReason || msg("当前系统不支持 Apple 本机翻译");
  const supported = (value: string) => value === "auto" || !caps?.appleLanguages || caps.appleLanguages.includes(value);
  const serviceDescription = local
    ? caps?.appleAvailable === false ? appleHint : msg("在本机离线翻译，关闭语言包下载窗后会在后台继续下载并在完成后自动生效。")
    : custom ? msg("独立调用所选模型，不会切换聊天模型。")
    : msg("无需 API Key，匿名服务高频请求可能受限。");
  const destinationLabel = custom ? profile?.host ?? "" : services[provider];
  const modeBadge = "rounded-full bg-surface-2 px-2 py-0.5 text-[11px] font-normal text-muted";

  return (
    <SettingCard>
      <SettingRow
        title={
          <span className="inline-flex items-center gap-2">
            <span>{msg("思考过程")}</span>
            <span className={modeBadge}>{msg("自动")}</span>
          </span>
        }
        description={msg("实时翻译展开的思考内容，可随时查看原文。")}
        control={
          <SettingSwitch
            ariaLabel={msg("思考过程翻译")}
            checked={enabled}
            disabled={!caps && !enabled && local}
            title={!caps && !enabled && local ? msg("正在检测系统翻译能力…") : undefined}
            onToggle={() => change(!enabled && local && !caps?.appleAvailable
              ? { enabled: true, provider: "google", approvedDestination: undefined }
              : { enabled: !enabled })}
          />
        }
      />
      <SettingRow
        title={
          <span className="inline-flex items-center gap-2">
            <span>{msg("执行计划")}</span>
            <span className={modeBadge}>{msg("手动")}</span>
          </span>
        }
        description={msg("在执行计划卡片右上角显示「翻译」，点击后按需翻译步骤与说明。")}
        control={
          <SettingSwitch
            ariaLabel={msg("执行计划翻译")}
            checked={planEnabled}
            disabled={!caps && !planEnabled && local}
            title={!caps && !planEnabled && local ? msg("正在检测系统翻译能力…") : undefined}
            onToggle={() => change(!planEnabled && local && !caps?.appleAvailable
              ? { planEnabled: true, provider: "google" }
              : { planEnabled: !planEnabled })}
          />
        }
      />
      {anyEnabled && <>
        <SettingRow title={msg("翻译服务")} description={serviceDescription} control={
          <SettingSelect ariaLabel={msg("翻译服务")} value={provider}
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
          <SettingRow title={msg("模型来源")} description={
            <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              {!profiles?.length && <span>{msg("暂无自配置模型来源，请先添加")}</span>}
              <button type="button" className={`rounded text-accent hover:underline ${FOCUS_RING}`} onClick={() => openProvider()}>{msg("管理模型来源")}</button>
            </span>
          } control={
            <SettingSelect
              ariaLabel={msg("模型来源")}
              value={profile?.id ?? ""}
              disabled={!profiles?.length}
              title={!profiles?.length ? msg("暂无自配置模型来源，请先添加") : undefined}
              options={[
                ...(!profile ? [{ value: "", label: settings.profileId ? msg("请重新选择来源") : msg("请选择模型来源"), disabled: true }] : []),
                ...(profiles ?? []).map(p => ({ value: p.id, label: p.name, hint: p.host })),
              ]}
              onChange={id => change({ profileId: id, model: translationModels(profiles?.find(p => p.id === id))[0] })} />
          } />
          {profile && <SettingRow title={msg("翻译模型")} description={msg("每次翻译可能产生额外的 API 费用。")} control={
            <SettingSelect ariaLabel={msg("翻译模型")} value={model && models.includes(model) ? model : msg("请选择翻译模型")}
              options={models.map(value => ({ value, label: value, hint: value }))}
              onChange={value => change({ model: value })} />
          } />}
        </>}
        <SettingRow title={msg("目标语言")} control={
          <SettingSelect ariaLabel={msg("目标语言")} value={targetLanguage}
            options={languages.filter(l => !local || supported(l.value))}
            onChange={value => change({ targetLanguage: value as TranslationSettings["targetLanguage"] })} />
        } />
        {!local && recipient && (
          enabled ? (
            <div className="flex flex-wrap items-center gap-3 py-4">
              <p className="setting-note min-w-48 flex-1 [overflow-wrap:anywhere]">
                {planEnabled
                  ? msg("展开的思考内容会自动发送至 {value}，点击执行计划的「翻译」时也会发送计划文本，可能包含私有代码或对话细节。", { value: destinationLabel })
                  : msg("自动展开和手动展开的思考内容会发送至 {value}，可能包含私有代码或对话细节。", { value: destinationLabel })}
                {recipient !== settings.approvedDestination && (
                  planEnabled ? msg("思考过程在确认前不会自动发送。") : msg("确认前不会发送。")
                )}
              </p>
              {recipient !== settings.approvedDestination ? (
                <button type="button" onClick={() => change({ approvedDestination: recipient })}
                  className={`rounded-lg bg-accent px-3 py-1.5 text-ui-sm text-accent-ink ${FOCUS_RING}`}>{msg("允许发送")}</button>
              ) : (
                <span className="inline-flex items-center gap-1 rounded-full bg-ok-soft px-2.5 py-0.5 text-ui-xs font-medium text-ok">
                  <IconCheck size={12} />
                  <span>{msg("已允许发送")}</span>
                </span>
              )}
            </div>
          ) : (
            <div className="py-4">
              <p className="setting-note [overflow-wrap:anywhere]">
                {msg("点击执行计划右上角的「翻译」时，会将当前计划文本发送至 {value}。", { value: destinationLabel })}
              </p>
            </div>
          )
        )}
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
              {msg("可更新至 {value}", { value: updateInfo?.latestVersion ?? "" })}
            </span>
          )}
          {failed && !updating && result?.canRetryWithoutTimeout && (
            <button
              type="button"
              onClick={() => void onUpdate(id, { noTimeout: true })}
              className="inline-flex items-center gap-1.5 rounded-[7px] bg-blue-soft px-2.5 py-1 text-[12px] font-medium text-blue transition-colors hover:bg-blue/15"
            >
              {msg("不限超时下载")}
            </button>
          )}
          {failed && !updating && result?.canFallbackDirect && (
            <button
              type="button"
              onClick={() => void onUpdate(id, { bypassGuard: true })}
              className="inline-flex items-center gap-1.5 rounded-[7px] bg-blue-soft px-2.5 py-1 text-[12px] font-medium text-blue transition-colors hover:bg-blue/15"
            >
              {msg("改用本机网络安装")}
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
                <span>{msg("更新中…")}</span>
              </>
            ) : (
              <span>{failed ? msg("重试") : msg("更新")}</span>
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
        {checking ? msg("检查中…") : msg("检查更新")}
      </button>
    </>
  );
}

function FontSettings({ settings, update }: {
  settings: Typography;
  update: (patch: Partial<Typography>) => void;
}) {
  const row = (key: keyof Typography, title: string, description: ReactNode, control: ReactNode) => {
    const isDefault = settings[key] === DEFAULT_TYPOGRAPHY[key];
    return (
      <SettingRow title={title} description={description} control={
        <div className="flex max-w-full items-center gap-1.5">
          <button
            type="button"
            title={isDefault ? msg("已是默认值") : msg("恢复默认{title}", { title })}
            aria-label={msg("恢复默认{title}", { title })}
            disabled={isDefault}
            onClick={() => update({ [key]: DEFAULT_TYPOGRAPHY[key] })}
            className={`grid size-7 shrink-0 place-items-center rounded-lg text-muted transition-colors hover:bg-hover hover:text-ink ${FOCUS_RING} disabled:cursor-not-allowed disabled:opacity-35 disabled:hover:bg-transparent disabled:hover:text-muted`}
          >
            <IconUndo size={14} />
          </button>
          {control}
        </div>
      } />
    );
  };

  function size(key: keyof typeof FONT_SIZES, title: string, example: ReactNode) {
    const value = settings[key];
    const { min, max } = FONT_SIZES[key];
    const button = `grid h-full w-9 place-items-center rounded-lg text-muted transition-colors hover:bg-hover hover:text-ink ${FOCUS_RING} disabled:cursor-not-allowed disabled:opacity-35 disabled:hover:bg-transparent disabled:hover:text-muted`;
    return row(key, title, example,
      <div role="group" aria-label={title} className="setting-field flex h-8 w-[220px] max-w-full items-center justify-between rounded-lg border border-line-default bg-canvas">
        <button type="button" title={value <= min ? msg("已达最小字号") : msg("减小{title}", { title })} aria-label={msg("减小{title}", { title })} disabled={value <= min}
          className={button} onClick={() => update({ [key]: value - 1 })}>
          <IconMinus size={14} />
        </button>
        <output className="text-ui-sm tabular-nums text-ink">{value} px</output>
        <button type="button" title={value >= max ? msg("已达最大字号") : msg("增大{title}", { title })} aria-label={msg("增大{title}", { title })} disabled={value >= max}
          className={button} onClick={() => update({ [key]: value + 1 })}>
          <IconPlus size={14} />
        </button>
      </div>,
    );
  }

  return (
    <SettingCard>
      {row("uiFont", msg("界面字体"), msg("用于消息、菜单和控件"),
        <SettingSelect ariaLabel={msg("界面字体")} value={settings.uiFont} options={UI_FONTS}
          onChange={value => update({ uiFont: value as Typography["uiFont"] })} />,
      )}
      {size("uiFontSize", msg("正文 / 界面字号"),
        <span className="inline-flex items-baseline gap-2">
          <span className="text-prose text-ink">{msg("新会话 · Helm 123")}</span>
          <span className="text-ui text-subtle">{msg("界面控件")}</span>
        </span>,
      )}
      {row("codeFont", msg("代码字体"), msg("用于代码块、差异和终端"),
        <SettingSelect ariaLabel={msg("代码字体")} value={settings.codeFont} options={CODE_FONTS}
          onChange={value => update({ codeFont: value as Typography["codeFont"] })} />,
      )}
      {size("codeFontSize", msg("代码字号"), <code className="text-code">id = "0O1lI"</code>)}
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
      data-preview={mode}
      className={`theme-choice ${FOCUS_RING}`}
    >
      <span className="theme-scene" aria-hidden="true">
        <span className="theme-window">
          <span className="theme-sidebar"><i /><i /><i /></span>
          <span className="theme-chat"><i /><i /><i /></span>
        </span>
      </span>
      <span className="theme-label flex min-w-0 items-center justify-center gap-1.5">
        {title}
        {selected && <IconCheck size={14} />}
      </span>
    </button>
  );
}

function buildSettingsSections(): {
  id: SettingsSection;
  label: string;
  subtitle: string;
  keywords: string;
  icon: ReactNode;
}[] {
  return [
    {
      id: "general",
      label: msg("通用"),
      subtitle: msg("配置运行环境、改动审查视图与快捷键"),
      keywords:
        "界面语言 language 日本語 한국어 English 简体中文 通用 默认运行环境 跟随最近 快捷键 改动 review 仓库 简洁 文件列表 diff 词级 逐字 行内 高亮 高光 word inline highlight 过程展开位置 思考 折叠 开头 结尾 自动归档 会话 按天数 未活动天数 防休眠 休眠 唤醒 保持唤醒 运行任务 定时任务 定时消息 sleep wake awake caffeinate schedule process auto archive older sessions days start end general harness keyboard shortcut",
      icon: <IconSettings size={15} />,
    },
    {
      id: "tasks",
      label: msg("全局任务"),
      subtitle: msg("管理 Router 工作区、会话上限与 macOS 提醒"),
      keywords:
        "全局任务 记忆 memory Router 主会话 进程 并发 上限 调度 工作区 密度 紧凑 标准 详细 通知 角标 Dock",
      icon: <IconTasks size={15} />,
    },
    {
      id: "appearance",
      label: msg("外观"),
      subtitle: msg("设置主题、侧边栏布局、字体和输入框天气，更改立即生效"),
      keywords:
        "侧边栏 布局 项目卡片 头像 平铺列表 按项目分组 sidebar layout cards avatar サイドバー 사이드바 界面字体 界面字号 代码字体 代码字号 字体大小 系统等宽 font size 外观 主题 液态玻璃 毛玻璃 liquid glass リキッドグラス 리퀴드 글래스 深色 浅色 跟随系统 对话框 输入框 天气 特效 粒子 动画 下雪 雪花 下雨 阳光 晴天 阴天 云 theme appearance dark light system weather snow rain sunny cloudy " +
        [...UI_FONTS, ...CODE_FONTS].map((f) => f.label).join(" "),
      icon: <IconAppearance size={15} />,
    },
    {
      id: "experiments",
      label: msg("实验性功能"),
      subtitle: msg("体验开发中的功能，使用方式可能随版本调整"),
      keywords:
        "AI 提交信息 输出语言 自定义语言 补充要求 commit message 运行环境 模型 推理强度 Claude Codex Antigravity harness model effort 内容翻译 思考过程翻译 执行计划翻译 计划翻译 翻译服务 目标语言 模型来源 bing google 谷歌 apple 本机 translation plan experimental",
      icon: <IconFlask size={15} />,
    },
    {
      id: "skills",
      label: msg("技能"),
      subtitle: msg("按运行环境安装内置技能，管理 Router 专属配置"),
      keywords: "技能 skill skills 子代理 子智能体 Antigravity agy Claude Codex 安装 卸载 Router MCP hooks 更新 升级",
      icon: <IconSparkles size={15} />,
    },
    {
      id: "harness-plugins",
      label: msg("运行环境插件"),
      subtitle: msg("接入其他 CLI，管理来源、配置和接口兼容性"),
      keywords: "插件 导入 本地 文件夹 Git 更新 CLI ACP adapter plugins harness",
      icon: <HarnessIcon id="plugin.settings" size={15} />,
    },
    {
      id: "claude",
      label: "Claude",
      subtitle: msg("Claude Code CLI、模型来源与接入方式"),
      keywords:
        "新会话默认值 默认权限模式 默认模型 默认思考强度 回合后提示建议 模型来源 当前模型来源 映射模型 管理模型来源配置 接入 ClaudeGuard Claude CLI 路径与版本 权限 模式 思考 强度 建议 官方 自配置 provider base url api key settings guard default mode model effort prompt suggestion",
      icon: <IconHarnessClaude size={15} />,
    },
    {
      id: "codex",
      label: "Codex",
      subtitle: msg("使用本机 Codex CLI 的登录和网络配置"),
      keywords: "历史 导入 会话 额度 登录 模型 权限 自动审批 推理强度 CLI config.toml",
      icon: <IconHarnessCodex size={15} />,
    },
    {
      id: "pi",
      label: "Pi",
      subtitle: msg("通过 pi-acp 使用本机 Pi CLI 和已有登录配置"),
      keywords: "pi-acp 模型 思考强度 登录 ACP",
      icon: <HarnessIcon id="pi" size={15} />,
    },
    {
      id: "kimi",
      label: "Kimi Code",
      subtitle: msg("使用本机 kimi acp 和已有登录配置"),
      keywords: "kimi code 模型 思考强度 登录 权限 计划 历史会话 导入 ACP",
      icon: <HarnessIcon id="kimi" size={15} />,
    },
    {
      id: "opencode",
      label: "OpenCode",
      subtitle: msg("使用本机 opencode acp 和已有登录配置"),
      keywords: "opencode 模型 思考强度 登录 ACP",
      icon: <HarnessIcon id="opencode" size={15} />,
    },
    {
      id: "antigravity",
      label: "Antigravity",
      subtitle: msg("Antigravity 使用自带的运行环境，网络设置沿用你的终端环境"),
      keywords:
        "状态 安装状态 安装 版本 二进制路径 路径 登录 新会话默认值 模型 模式 思考强度 模型列表更新于 限制 会话回退 分叉 侧边聊天 模型来源配置 额度 install version login model mode",
      icon: <IconHarnessAntigravity size={15} />,
    },
  ];
}

function filterSettingsSections<
  T extends { id: SettingsSection; label: string; subtitle: string; keywords: string },
>(
  sections: readonly T[],
  query: string,
  options?: {
    guardEnabled?: boolean | null;
    shortcuts?: Parameters<typeof shortcutLabel>[1];
    antigravityOptions?: ReturnType<typeof resolveEffectiveAcpOptions>["options"];
  },
): readonly T[] {
  const q = query.trim().toLowerCase();
  if (!q) return sections;
  const guardEnabled = options?.guardEnabled;
  const shortcuts = options?.shortcuts ?? {};
  const antigravityOptions = options?.antigravityOptions ?? [];
  return sections.filter(
    (item) =>
      item.label.toLowerCase().includes(q) ||
      item.subtitle.toLowerCase().includes(q) ||
      item.keywords.toLowerCase().includes(q) ||
      (item.id === "general" &&
        `${msg("界面语言")} ${msg("Diff 词级高亮")} ${msg("自动归档会话")} ${msg("未活动天数")} ${msg("运行任务时防止系统休眠")} ${msg("有定时任务时防止系统休眠")}`
          .toLowerCase()
          .includes(q)) ||
      (item.id === "claude" &&
        (guardEnabled
          ? "映射模型与路由 网关与状态 ClaudeGuard 连接状态 出口与租约"
          : "本机 Claude CLI 登录 认证 重新检测"
        )
          .toLowerCase()
          .includes(q)) ||
      (item.id === "general" &&
        SHORTCUTS.some((shortcut) =>
          `${shortcut.description} ${shortcutLabel(shortcut.id, shortcuts)}`.toLowerCase().includes(q),
        )) ||
      (item.id === "antigravity" &&
        antigravityOptions.some((option) =>
          `${option.name} ${option.id} ${acpOptionLabel(option, "antigravity")} ${option.options
            .map((value) => `${value.name} ${value.value}`)
            .join(" ")}`
            .toLowerCase()
            .includes(q),
        )),
  );
}

export function searchSettingsSectionIds(
  query: string,
  options?: Parameters<typeof filterSettingsSections>[2],
): SettingsSection[] {
  return filterSettingsSections(buildSettingsSections(), query, options).map((item) => item.id);
}

export function SettingsPage() {
  const [appVersion, setAppVersion] = useState(previewVersion);
  useEffect(() => {
    if ("__TAURI_INTERNALS__" in window) void getVersion().then(setAppVersion).catch(() => {});
  }, []);
  const language = useUiLanguage();
  const MODE_LABELS: Record<UiMode, string> = {
    default: msg("必要时询问"),
    auto: msg("自动模式"),
    acceptEdits: msg("自动编辑"),
    plan: msg("计划模式"),
    bypass: msg("全放行"),
  };

  const MODE_OPTIONS: { value: UiMode; label: string; desc: string; warn?: boolean }[] = [
    { value: "default", label: msg("必要时询问"), desc: msg("执行修改或命令前弹窗确认") },
    { value: "auto", label: msg("自动模式"), desc: msg("由官方安全分类器自动评估并放行常规操作") },
    { value: "acceptEdits", label: msg("自动编辑"), desc: msg("自动允许文件编辑，命令仍需确认") },
    { value: "plan", label: msg("计划模式"), desc: msg("只读分析并先制定执行计划") },
    { value: "bypass", label: msg("全放行"), desc: msg("除人工问答外自动允许工具调用"), warn: true },
  ];

  const MODE_PILL_OPTIONS: PillOption[] = MODE_OPTIONS.map((option) => ({
    value: option.value,
    label: option.label,
    description: option.desc,
    warn: option.warn,
    icon: <PermissionModeIcon mode={option.value} size={16} />,
  }));

  const EFFORT_LABELS: Record<string, string> = {
    default: msg("固定默认"),
    low: msg("低"),
    medium: msg("中"),
    high: msg("高"),
    xhigh: msg("超高"),
    max: msg("最大"),
  };

  const EFFORT_OPTIONS: { value: string; label: string }[] = [
    { value: "", label: msg("跟随最近新会话") },
    { value: "default", label: msg("固定为默认") },
    { value: "low", label: msg("低") },
    { value: "medium", label: msg("中") },
    { value: "high", label: msg("高") },
    { value: "xhigh", label: msg("超高") },
    { value: "max", label: msg("最大") },
  ];

  const SECTIONS = useMemo(buildSettingsSections, [language]);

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
  const login = { pi: "pi", opencode: "opencode auth login", kimi: "kimi login", codex: "codex login", antigravity: "agy" }[agent];
  const status = useApp((state) => state.harnessStatuses[agent]);
  const cwd = useApp((state) => (state.activeTabId ? state.tabs[state.activeTabId] : state.welcomeTab)?.cwd);
  const catalog = useApp((state) => getHarnessCatalogEntry(state.harnessCatalog, agent, cwd));
  const commitHarness = settings.commitHarness;
  const commitCatalog = useApp((state) =>
    commitHarness === "codex" || commitHarness === "antigravity"
      ? getHarnessCatalogEntry(state.harnessCatalog, commitHarness, cwd)
      : undefined,
  );
  const antigravityCatalog = useApp((state) => getHarnessCatalogEntry(state.harnessCatalog, "antigravity", cwd));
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
  const [detectingLocalClaude, setDetectingLocalClaude] = useState(false);
  const [detectingHarness, setDetectingHarness] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const mascotCover = useRef<MascotCover | null>(null);
  useEffect(() => {
    contentRef.current?.scrollTo({ top: 0 });
    setImportOpen(false);
  }, [section]);
  useEffect(() => setSection(initialSection), [initialSection]);
  useEffect(() => {
    const state = useApp.getState();
    if (section === "antigravity" || section === "codex") void state.refreshHarnessUsage(section);
    if (section === "antigravity" || section === "codex" || isExternalAcp(section)) {
      void state.refreshHarnessModels(section, false, cwd);
    }
    if (section === "experiments" && (commitHarness === "codex" || commitHarness === "antigravity")) {
      void state.refreshHarnessModels(commitHarness, false, cwd);
    }
  }, [section, cwd, commitHarness]);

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

  const commitModelOption = findAcpConfigOption(commitCatalog?.configOptions, "model");
  const commitModels = commitHarness === "claude"
    ? catalogModels.map((model) => ({ value: model.value, name: model.displayName, description: model.value }))
    : commitModelOption?.options ?? [];
  const chosenModel = settings.commitModel || (commitHarness === "claude"
    ? catalogModels.find((model) => model.value === "sonnet")?.value ?? catalogModels[0]?.value
    : commitModelOption?.currentValue);
  const chosenModelChoice = commitModels.find((model) => model.value === chosenModel);
  const commitEfforts = commitHarness === "claude"
    ? catalogModels.find((model) => model.value === chosenModel)?.supportedEffortLevels ?? []
    : resolveAcpThoughtChoices({
        modelValue: chosenModel,
        modelName: chosenModelChoice?.name,
        rawThoughtOption: findAcpConfigOption(commitCatalog?.configOptions, "thought_level"),
        modelCapabilities: commitCatalog?.modelCapabilities,
        thoughtLevelsByModel: commitCatalog?.thoughtLevelsByModel,
        allowRawForUnknownModel: chosenModel === commitModelOption?.currentValue,
      }).map((choice) => choice.value);

  const modelOptions = useMemo(
    () => [
      { value: "", label: msg("跟随最近新会话使用（自动记忆）") },
      { value: "default", label: msg("固定为默认（CLI / 配置决定）") },
      ...catalogModels
        .filter((model) => model.value !== "default")
        .map((model) => ({
          value: model.value,
          label: model.description ? `${model.displayName} · ${model.value}` : model.displayName,
        })),
    ],
    [catalogModels, language],
  );

  const sourceLabel = activeProfile ? msg("自配置「{name}」", { name: activeProfile.name }) : msg("官方登录");
  const rememberedModelLabel = recentPref?.model
    ? (catalogModels.find((m) => m.value === recentPref.model)?.displayName ?? recentPref.model)
    : msg("默认");
  const rememberedEffortLabel = recentPref?.effort
    ? (EFFORT_LABELS[recentPref.effort] ?? recentPref.effort)
    : msg("默认");

  const resolvedAntigravityOptions = useMemo(
    () =>
      resolveEffectiveAcpOptions({
        harness: "antigravity",
        live: false,
        catalogConfigOptions: antigravityCatalog?.configOptions,
        modelCapabilities: antigravityCatalog?.modelCapabilities,
        defaultMode: antigravityCatalog?.defaultMode,
        defaults: antigravityDefaults,
      }).options,
    [antigravityCatalog?.configOptions, antigravityCatalog?.modelCapabilities, antigravityCatalog?.defaultMode, antigravityDefaults, language],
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
            defaultMode: catalog?.defaultMode,
            defaults,
          }).options,
    [agent, resolvedAntigravityOptions, catalog?.configOptions, catalog?.modelCapabilities, catalog?.defaultMode, defaults, language],
  );

  const visibleSections = useMemo(
    () =>
      filterSettingsSections(SECTIONS, search, {
        guardEnabled,
        shortcuts: settings.shortcuts,
        antigravityOptions: resolvedAntigravityOptions,
      }),
    [SECTIONS, search, resolvedAntigravityOptions, settings.shortcuts, guardEnabled],
  );

  useEffect(() => {
    if (visibleSections.length && !visibleSections.some((s) => s.id === section)) {
      setSection(visibleSections[0].id);
    }
  }, [visibleSections, section]);

  const activeMeta = SECTIONS.find((s) => s.id === section) ?? SECTIONS[0];

  const handleRefreshGuard = async () => {
    setRefreshingGuard(true);
    try {
      await runRefreshGuard({
        refreshGuard,
        refreshCliVersion,
        getGuard: () => useApp.getState().guard,
        showToast,
      });
    } finally {
      setRefreshingGuard(false);
    }
  };

  const handleDetectLocalClaude = async () => {
    if (detectingLocalClaude) return;
    setDetectingLocalClaude(true);
    try {
      await runDetectLocalClaude({
        refreshLocalClaude,
        getToast: () => useApp.getState().toast,
        showToast,
      });
    } finally {
      setDetectingLocalClaude(false);
    }
  };

  const handleDetectHarness = async () => {
    if (detectingHarness) return;
    setDetectingHarness(true);
    try {
      await runDetectHarness({
        agent,
        refreshHarnessStatus: async () => {
          await refreshHarnessStatus();
          const state = useApp.getState();
          if (state.harnessStatuses[agent]?.installed) await state.refreshHarnessModels(agent, true, cwd);
        },
        getStatus: (id) => useApp.getState().harnessStatuses[id],
        showToast,
      });
    } finally {
      setDetectingHarness(false);
    }
  };

  return (
    <main aria-label={msg("设置")} className="settings-page relative z-10 flex min-w-0 flex-1 overflow-hidden">
        {/* Left Navigation Sidebar */}
        <div className="settings-sidebar flex w-[clamp(194px,21vw,262px)] shrink-0 flex-col px-3 pb-3">
          <div data-tauri-drag-region className="h-10 shrink-0" />
          <button
            type="button"
            onClick={() => setSettingsOpen(false)}
            title={msg("返回工作区 (Esc)")}
            className={`group/back settings-nav-item mb-2 flex h-9 items-center gap-2.5 rounded-[9px] px-2.5 text-left text-ink/80 transition-colors hover:bg-hover hover:text-ink ${FOCUS_RING}`}
          >
            <IconArrowLeft size={15} className="shrink-0 text-muted transition-colors group-hover/back:text-ink" />
            <span>{msg("返回工作区")}</span>
          </button>
          <div className="settings-search mb-2.5 flex h-8 items-center rounded-[9px] px-2.5 text-muted">
            <IconSearch size={14} className="shrink-0 text-muted" />
            <input
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              value={search}
              aria-label={msg("搜索设置")}
              onChange={(event) => setSearch(event.target.value)}
              onKeyDown={(event) => {
                if (isImeComposing(event)) return;
                if (event.key === "Escape" && search) {
                  event.preventDefault();
                  event.stopPropagation();
                  setSearch("");
                }
              }}
              placeholder={msg("搜索设置")}
              className="settings-nav-item min-w-0 flex-1 bg-transparent pl-2 text-ink outline-none placeholder:text-muted"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch("")}
                aria-label={msg("清除搜索")}
                className={`ml-1 rounded text-muted hover:text-ink ${FOCUS_RING}`}
              >
                <IconX size={12} />
              </button>
            )}
          </div>

          <nav aria-label={msg("设置分类")} className="relative isolate flex flex-1 flex-col gap-0.5 overflow-y-auto">
            <HoverHighlight />
            {!visibleSections.length && <p className="setting-note px-3">{msg("没有匹配的设置")}</p>}
            {visibleSections.map((item, index) => {
              const active = item.id === section;
              const harnessGroup = item.id === "harness-plugins" || isExternalAcp(item.id) || item.id === "claude" || item.id === "codex" || item.id === "antigravity";
              const previous = visibleSections[index - 1];
              const previousHarness = previous && (previous.id === "harness-plugins" || isExternalAcp(previous.id) || previous.id === "claude" || previous.id === "codex" || previous.id === "antigravity");
              return (
                <div key={item.id}>
                  {(!previous || harnessGroup !== previousHarness) && (
                    <div className="settings-nav-group px-2.5 pb-1 pt-3">
                      {harnessGroup ? msg("运行环境") : msg("设置")}
                    </div>
                  )}
                  <button
                    type="button"
                    aria-current={active ? "page" : undefined}
                    onClick={() => setSection(item.id)}
                    className={`nav-row settings-nav-item flex min-h-[35px] w-full items-center gap-2.5 px-2.5 text-left ${FOCUS_RING}`}
                  >
                    {item.icon}
                    <span className="truncate">{item.label}</span>
                    {item.id === "harness-plugins" && plugins.some(pluginProblem) &&
                      <IconAlertCircle className="ml-auto text-warn" size={14} />}
                  </button>
                </div>
              );
            })}
          </nav>

          <div className="flex items-center gap-2 px-2.5 pt-2 text-ui-xs text-muted">
            <span>Helm · v{appVersion}</span>
          </div>
        </div>

        {/* Right Content Area */}
        <div className="settings-content helm-sheet my-2 mr-2 flex min-w-0 flex-1 flex-col overflow-hidden">
          <div data-tauri-drag-region className="h-10 shrink-0" />
          <div ref={contentRef} className="min-h-0 flex-1 overflow-y-auto">
          <div key={section} className="settings-detail mx-auto w-full max-w-[860px] px-6 pb-12 pt-4 min-[900px]:px-10">
          <div className="pb-7">
            <h2 className="settings-title text-ink">
              {activeMeta.label}
            </h2>
            <p className="setting-note mt-1.5">{activeMeta.subtitle}</p>
          </div>

          <div className="settings-sections" data-section={section}>
            {section === "skills" && <BuiltinSkills />}
            {section === "harness-plugins" && <HarnessPlugins onBuiltin={id => { setSearch(""); setSection(id); }} />}
            {section === "experiments" && (
              <div>
                <h3 className="text-ink">{msg("AI 提交信息")}</h3>
                <SettingCard>
                  <SettingRow
                    title={msg("运行环境")}
                    description={msg("从任意 Git 面板手动生成，仅使用勾选的变更。生成结束后清理临时会话。")}
                    control={
                      <SettingSelect
                        ariaLabel={msg("提交信息运行环境")}
                        value={commitHarness}
                        options={[
                          { value: "auto", label: msg("跟随当前会话") },
                          { value: "claude", label: "Claude" },
                          { value: "codex", label: "Codex" },
                          { value: "antigravity", label: "Antigravity" },
                        ]}
                        onChange={(value) =>
                          updateSettings({
                            commitHarness: value as CommitHarness,
                            commitModel: "",
                            commitEffort: "",
                          })
                        }
                      />
                    }
                  />
                  {commitHarness !== "auto" && (
                    <>
                      <SettingRow
                        title={msg("模型")}
                        description={!commitModels.length ? msg("当前未获取到可选设置") : undefined}
                        control={
                          <SettingSelect
                            ariaLabel={msg("提交信息模型")}
                            value={settings.commitModel}
                            options={[
                              { value: "", label: msg("自动") },
                              ...(settings.commitModel && !commitModels.some((model) => model.value === settings.commitModel)
                                ? [{ value: settings.commitModel, label: settings.commitModel }]
                                : []),
                              ...commitModels.map((model) => ({
                                value: model.value,
                                label: model.name,
                                hint: model.description ?? undefined,
                              })),
                            ]}
                            onChange={(value) => updateSettings({ commitModel: value, commitEffort: "" })}
                          />
                        }
                      />
                      <SettingRow
                        title={msg("推理强度")}
                        control={
                          <SettingSelect
                            ariaLabel={msg("提交信息推理强度")}
                            disabled={!commitEfforts.length}
                            value={commitEfforts.includes(settings.commitEffort) ? settings.commitEffort : ""}
                            options={[
                              { value: "", label: msg("自动") },
                              ...commitEfforts.map((value) => ({
                                value,
                                label: EFFORT_LABELS[value] ?? value,
                              })),
                            ]}
                            onChange={(value) => updateSettings({ commitEffort: value })}
                          />
                        }
                      />
                    </>
                  )}
                  <SettingRow
                    title={msg("输出语言")}
                    description={msg("自动模式参考最近提交的标题，无历史时使用 Helm 界面语言")}
                    control={
                      <SettingSelect
                        ariaLabel={msg("输出语言")}
                        value={settings.commitLanguage}
                        options={[
                          { value: "auto", label: msg("自动") },
                          { value: "zh", label: msg("简体中文") },
                          { value: "en", label: msg("英文") },
                          { value: "custom", label: msg("自定义") },
                        ]}
                        onChange={(value) => updateSettings({ commitLanguage: value as CommitLanguage })}
                      />
                    }
                  />
                  {settings.commitLanguage === "custom" && (
                    <SettingRow
                      title={msg("自定义语言")}
                      description={msg("留空时使用自动模式")}
                      control={
                        <input
                          autoCorrect="off"
                          autoCapitalize="off"
                          spellCheck={false}
                          aria-label={msg("自定义语言")}
                          placeholder={msg("例如：繁體中文")}
                          value={settings.commitCustomLanguage}
                          className="rounded-lg border border-line bg-canvas px-3 py-2 text-sm text-ink"
                          onChange={(event) => updateSettings({ commitCustomLanguage: event.target.value })}
                        />
                      }
                    />
                  )}
                  <label className="setting-label block py-4 text-ink">
                    {msg("补充要求")}
                    <textarea
                      autoCorrect="off"
                      autoCapitalize="off"
                      spellCheck={false}
                      value={settings.commitInstructions}
                      rows={2}
                      placeholder={msg("例如：正文说明用户可见的影响")}
                      className="mt-2 block w-full rounded-lg border border-line bg-canvas px-3 py-2 text-sm font-normal"
                      onChange={(event) => updateSettings({ commitInstructions: event.target.value })}
                    />
                  </label>
                </SettingCard>
                <h3 className="text-ink">{msg("内容翻译")}</h3>
                <TranslationSettingsCard />
              </div>
            )}
            {section === "general" && (
              <div>
                <SettingCard>
                  <SettingRow title={msg("界面语言")} control={
                    <SettingSelect ariaLabel={msg("界面语言")} value={languagePreference()} menuWidth="w-full"
                      onChange={value => setLanguagePreference(value as LanguagePreference)}
                      options={[
                        { value: "system", label: msg("跟随系统") },
                        { value: "zh-CN", label: "简体中文" },
                        { value: "en", label: "English" },
                        { value: "ja", label: "日本語" },
                        { value: "ko", label: "한국어" },
                      ]} />
                  } />
                  <SettingRow
                    title={msg("默认运行环境")}
                    description={msg("新建会话时使用的运行环境")}
                    control={
                      <div role="group" aria-label={msg("默认运行环境")} className="seg-track harness-options flex flex-wrap">
                        <SelectionThumb value={settings.defaultHarness} />
                        {[{ value: "recent" as const, label: msg("跟随最近") }, ...HARNESSES.map(h => ({ value: h.id, label: h.label }))].map((option) => (
                          <button
                            key={option.value}
                            type="button"
                            aria-pressed={settings.defaultHarness === option.value}
                            onClick={() => updateSettings({ defaultHarness: option.value })}
                            className={`rounded-[6px] px-2.5 py-1 text-ui transition-colors ${FOCUS_RING} ${settings.defaultHarness === option.value ? "seg-thumb text-ink" : "text-muted hover:text-ink"}`}
                          >
                            {option.label}
                          </button>
                        ))}
                      </div>
                    }
                  />
                  <SettingRow
                    title={msg("Git 改动展示模式")}
                    description={msg("按 Git 仓库分组并支持提交操作，或切换为纯文件手风琴 Diff 列表")}
                    control={
                      <div role="group" aria-label={msg("Git 改动展示模式")} className="seg-track paired-options flex flex-wrap">
                        <SelectionThumb value={settings.reviewViewMode} />
                        {([
                          { value: "repo", label: msg("Git 仓库") },
                          { value: "files", label: msg("简洁文件") },
                        ] as { value: ReviewViewMode; label: string }[]).map((option) => (
                          <button
                            key={option.value}
                            type="button"
                            aria-pressed={settings.reviewViewMode === option.value}
                            onClick={() => updateSettings({ reviewViewMode: option.value })}
                            className={`rounded-[6px] px-2.5 py-1 text-ui transition-colors ${FOCUS_RING} ${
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
                  <SettingRow
                    title={msg("Diff 词级高亮")}
                    description={msg("在修改行内标出具体改动的词句；关闭后仅保留整行增删底色")}
                    control={
                      <SettingSwitch
                        ariaLabel={msg("Diff 词级高亮")}
                        checked={settings.diffWordHighlight}
                        onToggle={() => updateSettings({ diffWordHighlight: !settings.diffWordHighlight })}
                      />
                    }
                  />
                  <SettingRow
                    title={msg("过程展开位置")}
                    description={msg("再次展开时，优先恢复上次查看的位置。")}
                    control={
                      <div role="group" aria-label={msg("过程展开位置")} className="seg-track paired-options flex flex-wrap">
                        <SelectionThumb value={settings.processOpenPosition} />
                        {([
                          { value: "start", label: msg("开头") },
                          { value: "end", label: msg("结尾") },
                        ] as { value: ProcessOpenPosition; label: string }[]).map((option) => (
                          <button
                            key={option.value}
                            type="button"
                            aria-pressed={settings.processOpenPosition === option.value}
                            onClick={() => updateSettings({ processOpenPosition: option.value })}
                            className={`rounded-[6px] px-2.5 py-1 text-ui transition-colors ${FOCUS_RING} ${
                              settings.processOpenPosition === option.value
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
                <SettingCard>
                  <SettingRow
                    title={msg("自动归档会话")}
                    description={msg("将超过 {days} 天没有活动的会话移到「已归档」，可随时取消归档。", { days: settings.autoArchiveDays })}
                    control={
                      <SettingSwitch
                        ariaLabel={msg("自动归档会话")}
                        checked={settings.autoArchiveEnabled}
                        onToggle={() => updateSettings({ autoArchiveEnabled: !settings.autoArchiveEnabled })}
                      />
                    }
                  />
                  {settings.autoArchiveEnabled && (
                    <SettingRow
                      title={msg("未活动天数")}
                      description={msg("当前、置顶、未读、运行中、待确认或异常的会话不会自动归档。")}
                      control={
                        <PositiveIntegerControl
                          label={msg("未活动天数")}
                          value={settings.autoArchiveDays}
                          onCommit={(autoArchiveDays) => updateSettings({ autoArchiveDays })}
                        />
                      }
                    />
                  )}
                </SettingCard>
                <SettingCard>
                  <SettingRow
                    title={msg("运行任务时防止系统休眠")}
                    description={msg("在 Helm 运行会话、自动化或后台任务时，让电脑保持唤醒状态（屏幕仍可正常熄屏）。")}
                    control={
                      <SettingSwitch
                        ariaLabel={msg("运行任务时防止系统休眠")}
                        checked={settings.preventSleepWhileRunning}
                        onToggle={() =>
                          updateSettings({
                            preventSleepWhileRunning: !settings.preventSleepWhileRunning,
                          })
                        }
                      />
                    }
                  />
                  <SettingRow
                    title={msg("有定时任务时防止系统休眠")}
                    description={msg("存在已开启的定时消息或正在执行定时发送时，让电脑保持唤醒状态，以确保按时触发。")}
                    control={
                      <SettingSwitch
                        ariaLabel={msg("有定时任务时防止系统休眠")}
                        checked={settings.preventSleepForSchedules}
                        onToggle={() =>
                          updateSettings({
                            preventSleepForSchedules: !settings.preventSleepForSchedules,
                          })
                        }
                      />
                    }
                  />
                </SettingCard>
                <h3 className="flex items-center justify-between text-ink">
                  <span className="inline-flex items-center gap-2"><IconKeyboard size={15} className="text-muted" />{msg("快捷键")}</span>
                  {Object.keys(settings.shortcuts).length > 0 && (
                    <button
                      type="button"
                      onClick={() => updateSettings({ shortcuts: {} })}
                      className="rounded-md px-2 py-0.5 text-ui-sm font-normal text-muted transition-colors hover:bg-hover hover:text-ink"
                    >
                      {msg("恢复全部默认")}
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
                <h3 className="text-ink">{msg("新会话默认值")}</h3>
                <SettingCard>
                  <SettingRow
                    title={msg("默认权限模式")}
                    description={
                      MODE_OPTIONS.find((m) => m.value === settings.defaultMode)?.desc ??
                      msg("新建会话时应用的工具执行权限策略")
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
                        triggerClassName={`setting-field inline-flex h-8 w-[220px] max-w-full items-center justify-between gap-2 rounded-lg border border-line bg-canvas px-2.5 text-[12.5px] transition-colors hover:border-line-strong hover:bg-hover ${FOCUS_RING} [&>span:nth-child(2)]:flex-1 [&>span:nth-child(2)]:text-left ${
                          settings.defaultMode === "bypass" ? "text-warn" : "text-ink"
                        }`}
                        onChange={(value) => updateSettings({ defaultMode: value as UiMode })}
                      />
                    }
                  />
                  <SettingRow
                    title={msg("默认模型")}
                    description={
                      settings.defaultModel === null
                        ? recentPref
                          ? msg("当前「{sourceLabel}」最近记忆：{rememberedModelLabel} · 思考 {rememberedEffortLabel}", { sourceLabel, rememberedModelLabel, rememberedEffortLabel })
                          : msg("将自动记忆「{sourceLabel}」最近在新会话中选择的模型（当前尚未记录）", { sourceLabel })
                        : msg("新建对话时固定预选的模型档位（当前「{sourceLabel}」记忆：{rememberedModelLabel} · 思考 {rememberedEffortLabel}）", { sourceLabel, rememberedModelLabel, rememberedEffortLabel })
                    }
                    control={
                      <SettingSelect
                        ariaLabel={msg("默认模型")}
                        value={settings.defaultModel ?? ""}
                        onChange={(value) => updateSettings({ defaultModel: value || null })}
                        options={modelOptions}
                      />
                    }
                  />
                  <div className="py-4">
                    <div className="setting-label text-ink">{msg("默认思考强度")}</div>
                    <div className="setting-note mt-1">
                      {msg("控制新会话默认启用多深度的推理链（需所选模型支持）")}
                    </div>
                    <div role="group" aria-label={msg("默认思考强度")} className="seg-track mt-3 flex flex-wrap">
                      <SelectionThumb value={settings.defaultEffort ?? ""} />
                      {EFFORT_OPTIONS.map((opt) => {
                        const active = (settings.defaultEffort ?? "") === opt.value;
                        return (
                          <button
                            key={opt.value || "default"}
                            type="button"
                            aria-pressed={active}
                            onClick={() => updateSettings({ defaultEffort: opt.value || null })}
                            className={`rounded-[6px] px-2.5 py-1 text-ui transition-colors ${FOCUS_RING} ${
                              active
                                ? "seg-thumb text-ink"
                                : "text-muted hover:text-ink"
                            }`}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  <SettingRow
                    title={msg("回合后提示建议")}
                    description={msg("每轮回复结束后显示预测的下一步指令建议，仅对新启动的 Claude 会话生效")}
                    control={
                      <SettingSwitch
                        ariaLabel={msg("回合后提示建议")}
                        checked={settings.promptSuggestions}
                        onToggle={() =>
                          updateSettings({ promptSuggestions: !settings.promptSuggestions })
                        }
                      />
                    }
                  />
                </SettingCard>
              </div>
            )}

            {section === "tasks" && (() => {
              const anyNotificationEnabled =
                settings.taskPending || settings.taskErrors || settings.taskDone;
              return (
              <div>
                <SettingCard>
                  <SettingRow title={msg("普通主会话进程上限")} description={msg("手动创建和 Router 派发的会话共用。Router 按需另占 1 个名额。")}
                    control={
                      <PositiveIntegerControl
                        label={msg("普通主会话进程上限")}
                        value={settings.maxLiveProcesses}
                        onCommit={(maxLiveProcesses) => updateSettings({ maxLiveProcesses })}
                      />
                    }
                  />
                  <SettingRow title={msg("Router 专属工作区")}
                    description={<span className="break-all">{routerPath||msg("首次使用前选择位置，调度工具仅对 Router 开放")}</span>}
                    control={
                      <button
                        type="button"
                        disabled={routerBusy}
                        title={routerBusy ? msg("Router 正在回复，完成后可修改") : undefined}
                        onClick={() => useRouter.setState({ setup: true })}
                        className={`rounded-lg px-2.5 py-1.5 text-[13px] text-blue hover:bg-hover ${FOCUS_RING} disabled:cursor-not-allowed disabled:opacity-50`}
                      >
                        {routerPath ? msg("重新选择") : msg("设置工作区")}
                      </button>
                    }
                  />
                  <MemorySettings />
                  <SettingRow title={msg("显示密度")} control={<SettingSelect ariaLabel={msg("显示密度")} value={settings.taskDensity}
                    options={[{value:"compact",label:msg("紧凑")},{value:"standard",label:msg("标准")},{value:"detailed",label:msg("详细")}]}
                    onChange={value=>updateSettings({taskDensity:value as typeof settings.taskDensity})} />} />
                </SettingCard>
                <h3 className="text-ink">{msg("系统通知")}</h3>
                <SettingCard>
                  {([
                    ["taskPending", msg("需要审批或回答")],
                    ["taskErrors", msg("任务执行异常")],
                    ["taskDone", msg("任务执行完成")],
                  ] as const).map(([key, title]) => (
                    <SettingRow
                      key={key}
                      title={title}
                      control={
                        <SettingSwitch
                          ariaLabel={title}
                          checked={settings[key]}
                          onToggle={() => updateSettings({ [key]: !settings[key] })}
                        />
                      }
                    />
                  ))}
                  <SettingRow
                    title={msg("仅在 Helm 位于后台时通知")}
                    description={
                      !anyNotificationEnabled
                        ? msg("请先开启至少一项上方通知事件")
                        : msg("仅影响上方系统通知，不影响 Dock 角标")
                    }
                    control={
                      <SettingSwitch
                        ariaLabel={msg("仅在 Helm 位于后台时通知")}
                        checked={settings.taskBackground}
                        disabled={!anyNotificationEnabled}
                        title={!anyNotificationEnabled ? msg("请先开启至少一项上方通知事件") : undefined}
                        onToggle={() => updateSettings({ taskBackground: !settings.taskBackground })}
                      />
                    }
                  />
                  <SettingRow
                    title={msg("显示 Dock 待处理角标")}
                    description={msg("与上方通知开关独立，按待确认请求数显示")}
                    control={
                      <SettingSwitch
                        ariaLabel={msg("显示 Dock 待处理角标")}
                        checked={settings.taskBadge}
                        onToggle={() => updateSettings({ taskBadge: !settings.taskBadge })}
                      />
                    }
                  />
                </SettingCard>
              </div>
              );
            })()}

            {section === "appearance" && (
              <div>
                <div role="group" aria-label={msg("外观主题")} className="theme-choices">
                  {THEMES.map(({ value, label }) => (
                    <ThemePreviewCard
                      key={value}
                      mode={value}
                      title={label}
                      selected={settings.theme === value}
                      onSelect={() => updateSettings({ theme: value })}
                    />
                  ))}
                </div>
                <SettingCard>
                  <SettingRow
                    title={<span className="flex items-center gap-1.5">{msg("液态玻璃")}<IconGlass className="text-muted" size={14.5} /></span>}
                    description={msg("让侧栏、卡片和输入框透出背景，随主题切换深浅。")}
                    control={
                      <SettingSwitch
                        ariaLabel={msg("液态玻璃")}
                        checked={settings.liquidGlass}
                        onToggle={() => updateSettings({ liquidGlass: !settings.liquidGlass })}
                      />
                    }
                  />
                </SettingCard>
                <h3 className="text-ink">{msg("侧边栏布局")}</h3>
                <SidebarLayoutPicker />
                <FontSettings settings={settings} update={updateSettings} />
                <SettingCard>
                  <SettingRow
                    title={msg("输入框天气")}
                    control={
                      <div role="group" aria-label={msg("输入框天气")} className="seg-track flex flex-wrap">
                        <SelectionThumb value={settings.composerWeather} />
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
                    title={msg("输入框桌宠")}
                    description={msg("站在输入框上沿，随天气换装，切换运行环境时换班")}
                    control={
                      <SettingSwitch
                        ariaLabel={msg("输入框桌宠")}
                        checked={settings.composerMascot}
                        onToggle={() => updateSettings({ composerMascot: !settings.composerMascot })}
                      />
                    }
                  />
                  <div aria-hidden="true" className="weather-preview overflow-hidden px-6 pb-6 pt-24">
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
                <h3 className="text-ink">{msg("模型来源")}</h3>
                <SettingCard>
                  <SettingRow
                    title={msg("当前模型来源")}
                    description={
                      activeProfile
                        ? msg("正在使用自配置「{name}」· {baseUrl}", { name: activeProfile.name, baseUrl: activeProfile.baseUrl })
                        : msg("当前使用官方 claude.ai 登录，未写入第三方配置")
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
                        {activeProfile ? activeProfile.name : msg("官方登录")}
                      </span>
                    }
                  />
                  {activeProfile && (
                    <SettingRow
                      title={guardEnabled ? msg("映射模型与路由") : msg("映射模型")}
                      description={[
                        msg("主模型 {model}", { model: activeProfile.model }),
                        guardEnabled && msg("路由 {route}", { route: activeProfile.route === "direct" ? msg("直连网关") : msg("家宽出口") }),
                        activeProfile.contextWindow != null && msg("上下文 {size}", { size: formatTokenSetting(activeProfile.contextWindow) }),
                        activeProfile.autoCompactWindow != null && msg("自动压缩 {size}", { size: formatTokenSetting(activeProfile.autoCompactWindow) }),
                      ].filter(Boolean).join(" · ")}
                      control={
                        <button
                          type="button"
                          onClick={() => {
                            setSettingsOpen(false);
                            openProvider("restore");
                          }}
                          className="rounded-[8px] border border-line px-3 py-1.5 text-[12.5px] text-ink transition-colors hover:bg-hover"
                        >
                          {msg("恢复官方登录")}
                        </button>
                      }
                    />
                  )}
                  <SettingRow
                    title={msg("管理模型来源配置")}
                    description={msg("新增、编辑、预览当前 Claude 配置目录下的 settings.json 变更或切换自定义端点")}
                    control={
                      <button
                        type="button"
                        onClick={() => {
                          setSettingsOpen(false);
                          openProvider();
                        }}
                        className="rounded-[8px] bg-accent px-3.5 py-1.5 text-[12.5px] font-medium text-accent-ink transition-opacity hover:opacity-90"
                      >
                        {msg("打开配置管理")}
                      </button>
                    }
                  />
                </SettingCard>

                {provider && provider.drift.length > 0 && (
                  <div className="flex items-start gap-2.5 rounded-[12px] border border-warn/30 bg-warn/10 px-4 py-3 text-[12.5px] text-warn">
                    <IconAlertCircle size={16} className="mt-0.5 shrink-0" />
                    <div>
                      {msg("检测到当前 Claude 配置目录下的")} <code className="font-mono">settings.json</code> {msg("中的")}{" "}
                      {provider.drift.join("、")} {msg("与当前配置不一致，建议在配置管理中重新应用或恢复。")}
                    </div>
                  </div>
                )}
              </div>
            )}

            {section === "claude" && (
              <div>
                <h3 className="text-ink">{msg("CLI 接入")}</h3>
                <SettingCard>
                  <SettingRow
                    title={msg("接入 ClaudeGuard")}
                    description={
                      switchingGuard
                        ? msg("正在切换接入方式…")
                        : guardEnabled === null
                          ? msg("正在检测接入状态…")
                          : guardEnabled
                            ? msg("Claude 会话须经网关放行")
                            : msg("使用本机 Claude Code CLI 及终端环境")
                    }
                    control={
                      <SettingSwitch
                        ariaLabel={msg("接入 ClaudeGuard")}
                        checked={guardEnabled === true}
                        disabled={guardEnabled === null || switchingGuard}
                        title={
                          switchingGuard
                            ? msg("正在切换接入方式…")
                            : guardEnabled === null
                              ? msg("正在检测接入状态…")
                              : undefined
                        }
                        onToggle={() => void setGuardEnabled(!guardEnabled)}
                      />
                    }
                  />
                  {guardEnabled === false && (
                    <SettingRow
                      title={msg("本机 Claude CLI")}
                      description={
                        <div className="space-y-1">
                          <div>
                            {localClaudeBin
                              ? <span title={localClaudeBin} className="break-all">{cliVersion ?? msg("未能读取版本")} · {localClaudeBin}</span>
                              : localClaudeBin === null ? msg("未检测到 Claude Code CLI，请先安装 claude") : msg("正在检测 CLI")}
                          </div>
                          {claudeUpdateResult && !claudeUpdateResult.success && (
                            <div className="text-[12px] text-danger" title={claudeUpdateResult.message ?? undefined}>
                              {claudeUpdateResult.message || msg("更新失败")}
                            </div>
                          )}
                        </div>
                      }
                      control={
                        <div className="flex flex-wrap items-center justify-end gap-2 text-[12px] text-muted">
                          {localClaudeBin && <span>{authLoggedIn === true ? msg("已认证") : authLoggedIn === false ? msg("未登录") : msg("认证状态待确认")}</span>}
                          {localClaudeBin && authLoggedIn === false && (
                            <button type="button" className="rounded-md px-2 py-1 text-ink hover:bg-hover"
                              onClick={() => void bridge.claudeLoginTerminal("").catch((error: { message?: string }) => {
                                showToast(error.message ?? String(error), "warn");
                              })}>{msg("在终端中登录")}</button>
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
                          <button
                            type="button"
                            disabled={detectingLocalClaude}
                            aria-busy={detectingLocalClaude}
                            className={`inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-ink hover:bg-hover ${FOCUS_RING} disabled:cursor-not-allowed disabled:opacity-50`}
                            onClick={() => void handleDetectLocalClaude()}
                          >
                            {detectingLocalClaude && (
                              <span className="spinner !h-2.5 !w-2.5" aria-hidden="true" />
                            )}
                            <span>{detectingLocalClaude ? msg("检测中…") : msg("重新检测")}</span>
                          </button>
                        </div>
                      }
                    />
                  )}
                </SettingCard>
              </div>
            )}
            {section === "claude" && guardEnabled && (
              <div>
                <h3 className="text-ink">{msg("网关与状态")}</h3>
                <SettingCard>
                  <SettingRow
                    title={msg("ClaudeGuard 连接状态")}
                    description={
                      !guard
                        ? msg("正在检测本地守卫服务")
                        : !guard.reachable
                          ? guard.gateCode?.startsWith("guard_") ? guard.reason ?? msg("未检测到运行中的 ClaudeGuard") : msg("未检测到运行中的 ClaudeGuard")
                          : guard.gateOpen && !guard.canLaunch
                            ? guard.reason ?? msg("闸门已开放，但暂时无法启动 Claude")
                            : guard.gateOpen
                              ? guard.reason ?? msg("闸门开放，允许启动会话")
                              : guard.reason ?? msg("闸门关闭，已拦截会话启动")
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
                          ? msg("检查中")
                          : !guard.reachable
                            ? msg("未运行")
                            : guard.gateOpen && !guard.canLaunch
                              ? msg("需处理")
                              : guard.gateOpen
                                ? msg("已放行")
                                : msg("已关闭")}
                      </span>
                    }
                  />
                  <SettingRow
                    title={msg("出口与租约")}
                    description={
                      guard?.reachable
                        ? msg("出口国家/地区：{value} · 时区：{value2}", { value: guard.exitCountry ?? "--", value2: guard.timezone ?? "--" })
                        : msg("连接 ClaudeGuard 后显示出口与安全租约信息")
                    }
                    control={
                      <span className="font-mono text-[12px] text-muted">
                        {guard?.gateOpen
                          ? msg("剩余 {leaseRemainingSec}s / {leaseDurationSec}s", { leaseRemainingSec: guard.leaseRemainingSec, leaseDurationSec: guard.leaseDurationSec })
                          : "--"}
                      </span>
                    }
                  />
                  <SettingRow
                    title={<span className="whitespace-nowrap">{msg("Claude CLI 路径与版本")}</span>}
                    description={
                      <div className="space-y-1">
                        <span className="flex min-w-0 items-center gap-1">
                          <span className="shrink-0">{cliVersion ?? msg("未检测到版本")} ·</span>
                          <span title={guard?.claudeBin ?? ""} className="flex min-w-0 font-mono">
                            {guard?.claudeBin ? <>
                              <span className="min-w-0 truncate">{guard.claudeBin.slice(0, guard.claudeBin.lastIndexOf("/") + 1)}</span>
                              <span dir="rtl" className="min-w-0 max-w-[50%] shrink truncate">{guard.claudeBin.slice(guard.claudeBin.lastIndexOf("/") + 1)}</span>
                            </> : msg("等待 ClaudeGuard 报告 CLI 路径")}
                          </span>
                        </span>
                        {claudeUpdateResult && !claudeUpdateResult.success && (
                          <div className="text-[12px] text-danger" title={claudeUpdateResult.message ?? undefined}>
                            {claudeUpdateResult.message || msg("更新失败")}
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
                          <span>{msg("刷新")}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => void bridge.openGuardApp().catch((error: { message?: string }) => showToast(error.message ?? String(error), "warn"))}
                          className="rounded-[8px] border border-line px-3 py-1.5 text-[12.5px] text-ink transition-colors hover:bg-hover"
                        >
                          {msg("打开 ClaudeGuard")}
                        </button>
                      </div>
                    }
                  />
                </SettingCard>
              </div>
            )}
            {(section === "antigravity" || section === "codex" || isExternalAcp(section)) && (
              <div>
                <h3 className="text-ink">{msg("状态")}</h3>
                <SettingCard>
                  <SettingRow
                    title={msg("安装状态")}
                    description={status?.installed === false ? agent === "pi" ? msg("需要 Pi CLI 和 pi-acp 适配器") : agent === "kimi" ? msg("请安装 Kimi Code CLI 并运行 kimi login") : agent === "opencode" ? msg("请先安装 OpenCode CLI") : agent === "codex" ? msg("未找到 codex，请先安装 Codex CLI") : msg("未找到 agy，请先安装 Antigravity CLI 并完成登录") : undefined}
                    control={
                      <div className="flex items-center gap-3 text-[12px] text-muted">
                        <span>{status ? status.installed ? msg("已安装") : msg("未安装") : msg("检测中")}</span>
                        <button
                          type="button"
                          disabled={detectingHarness}
                          aria-busy={detectingHarness}
                          onClick={() => void handleDetectHarness()}
                          className={`inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-ink hover:bg-hover ${FOCUS_RING} disabled:cursor-not-allowed disabled:opacity-50`}
                        >
                          {detectingHarness && (
                            <span className="spinner !h-2.5 !w-2.5" aria-hidden="true" />
                          )}
                          <span>{detectingHarness ? msg("检测中…") : msg("重新检测")}</span>
                        </button>
                      </div>
                    }
                  />
                  <SettingRow
                    title={msg("版本")}
                    description={
                      agentUpdateResult && !agentUpdateResult.success ? (
                        <span className="text-danger" title={agentUpdateResult.message ?? undefined}>
                          {agentUpdateResult.message || msg("更新失败")}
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
                    title={msg("二进制路径")}
                    control={<span title={status?.binPath ?? ""} className="block max-w-[min(280px,100%)] truncate font-mono text-[12px] text-muted">{status?.binPath ?? "--"}</span>}
                  />
                  <SettingRow
                    title={msg("登录")}
                    control={
                      <div className="flex items-center gap-2 text-[12px] text-muted">
                        <span>{msg("在终端运行 {login} 完成登录", { login })}</span>
                        <button
                          type="button"
                          title={msg("复制 {login}", { login })}
                          aria-label={msg("复制 {login}", { login })}
                          onClick={() => void navigator.clipboard.writeText(login)
                            .then(() => useApp.getState().showToast(msg("已复制 {login}", { login })))
                            .catch(() => useApp.getState().showToast(msg("复制失败"), "error"))}
                          className="rounded-md p-1 text-muted hover:bg-hover hover:text-ink"
                        >
                          <IconCopy size={14} />
                        </button>
                      </div>
                    }
                  />
                </SettingCard>
                {(agent === "codex" || agent === "kimi") && (
                  <SettingCard>
                    <SettingRow
                      title={msg("历史会话")}
                      description={
                        agent === "kimi"
                          ? msg("从本机 Kimi Code CLI 和桌面端选择对话。归档仅在 Helm 生效。")
                          : msg("从本机 Codex CLI 和桌面端选择对话。归档仅在 Helm 生效。")
                      }
                      control={
                        <button
                          type="button"
                          disabled={!status?.installed}
                          title={
                            !status?.installed
                              ? agent === "kimi"
                                ? msg("请先安装 Kimi Code CLI")
                                : msg("请先安装 Codex CLI")
                              : undefined
                          }
                          onClick={() => setImportOpen(true)}
                          className={`rounded-lg border border-line px-3 py-1.5 text-[12px] hover:bg-hover ${FOCUS_RING} disabled:cursor-not-allowed disabled:opacity-50`}
                        >
                          {msg("导入历史会话")}
                        </button>
                      }
                    />
                    {importOpen && (
                      agent === "kimi"
                        ? <KimiImport close={() => setImportOpen(false)} />
                        : <CodexImport close={() => setImportOpen(false)} />
                    )}
                  </SettingCard>
                )}
                <h3 className="text-ink">{msg("新会话默认值")}</h3>
                <SettingCard>
                  {agent === "codex" && <SettingRow title={msg("权限")} description={codexMode.options.find(o => o.value === (defaults?.mode ?? "review"))?.description}
                    control={<SettingSelect ariaLabel={msg("权限")} value={defaults?.mode ?? "review"} options={codexMode.options.map(o => ({value:o.value,label:o.name}))}
                      onChange={async value => {
                        if (value === "full" && !await confirmCodexFullAccess(true)) return;
                        setAcpDefault("codex", "mode", value);
                      }} />} />}
                  {resolvedAcpOptions.length === 0 ? (
                    <div className="setting-note py-3">{msg("当前未获取到可选设置")}</div>
                  ) : (() => {
                    const modelOpt = findAcpConfigOption(resolvedAcpOptions, "model");
                    const selectedModel = modelOpt ? (defaults?.[modelOpt.id] || modelOpt.currentValue) : undefined;
                    const selectedModelChoice = modelOpt?.options.find((o) => o.value === selectedModel);
                    return (
                      <>
                        {resolvedAcpOptions.map((option) => {
                          const category = acpOptionCategory(option);
                          const isThought = category === "thought_level";
                          const isMode = category === "mode";
                          if ((isMode || option.id === "collaboration") && agent === "codex") return null;
                          if (isMode && agent === "kimi") {
                            const value = option.currentValue;
                            const mode = acpModePresentation(agent, value);
                            return <SettingRow key={option.id} title={acpOptionLabel(option, agent)}
                              description={acpOptionValueDescription(option, value, agent)}
                              control={<span className={`flex items-center gap-1.5 text-ui-sm ${mode?.color ?? "text-muted"}`}>
                                {mode && <PermissionModeIcon mode={mode.icon} size={14} />}
                                {value ? `${msg("跟随 CLI")} · ${acpOptionValueLabel(option, value, agent)}` : msg("跟随 CLI")}
                              </span>} />;
                          }
                          const choices = isThought
                            ? resolveAcpThoughtChoices({
                                modelValue: selectedModel,
                                modelName: selectedModelChoice?.name,
                                rawThoughtOption: option,
                                modelCapabilities: catalog?.modelCapabilities,
                                thoughtLevelsByModel: catalog?.thoughtLevelsByModel,
                                allowRawForUnknownModel: agent !== "kimi" && agent !== "pi" && agent !== "opencode",
                              })
                            : agent === "antigravity" && isMode && !option.options.some((item) => item.value === ACP_TURBO_MODE)
                              ? [...option.options, { value: ACP_TURBO_MODE, name: msg("全放行") }]
                              : option.options;
                          if (isThought && choices.length === 0) return null;
                          const currentDefault = defaults?.[option.id] ?? "";
                          const label = acpOptionLabel(option, agent);
                          const cliValue = choices.find((choice) => choice.value === option.currentValue)?.value;
                          const followLabel = isMode && agent === "antigravity"
                            ? msg("跟随 CLI") : msg("跟随 {value} 默认", { value: harnessLabel(agent) });
                          const modeDescription = isMode
                            ? acpOptionValueDescription(option, currentDefault || cliValue || "", agent)
                            : undefined;
                          return (
                            <SettingRow
                              key={option.id}
                              title={label}
                              description={modeDescription}
                              control={
                                <SettingSelect ariaLabel={label} value={currentDefault} onChange={(value) => setAcpDefault(agent, option.id, value || null)}
                                  options={[
                                    { value: "", label: cliValue ? `${followLabel} · ${acpOptionValueLabel(option, cliValue, agent)}` : followLabel },
                                    ...(currentDefault && !choices.some((value) => value.value === currentDefault)
                                      ? [{ value: currentDefault, label: acpOptionValueLabel(option, currentDefault, agent) }] : []),
                                    ...choices.map((choice) => {
                                      const mode = isMode ? acpModePresentation(agent, choice.value) : undefined;
                                      return {
                                        value: choice.value,
                                        label: agent === "antigravity" && choice.value === ACP_TURBO_MODE
                                          ? msg("全放行 (Turbo)")
                                          : acpOptionValueLabel(option, choice.value, agent),
                                        hint: acpOptionValueDescription(option, choice.value, agent),
                                        icon: mode && <PermissionModeIcon mode={mode.icon} size={14} className={mode.color} />,
                                      };
                                    }),
                                  ]} />
                              }
                            />
                          );
                        })}
                      </>
                    );
                  })()}
                </SettingCard>
                {catalog && <div className="text-[11.5px] text-subtle">{msg("模型列表更新于 {value}", { value: relativeTime(catalog.updatedAtMs) })}</div>}
                {!isExternalAcp(agent) && <><h3 className="text-ink">{msg("剩余额度")}</h3>
                <SettingCard><div className="py-3">
                  <QuotaPanel harness={agent} title={false} />
                </div></SettingCard></>}
                <h3 className="text-ink">{msg("限制")}</h3>
                <ul className="list-inside list-disc space-y-1 text-[12px] text-muted">
                  {(isExternalAcp(agent) ? [
                    msg("模型和思考强度以当前 ACP 会话返回的选项为准，暂不提供账户额度。"),
                    msg("侧边分叉和已移除的会话可能仍保存在 CLI 中。"),
                    agent === "pi" ? msg("Pi 原生工具可能直接执行。请只在可信项目中使用，授权提示取决于 Pi 扩展。")
                      : agent === "kimi" ? msg("按需询问会自动放行常规操作，敏感操作仍需确认。全放行也会自动批准敏感操作，执行计划仍需确认。旧版 Kimi Code 的模式或行为可能不同；需要逐次确认时请选择询问。")
                        : msg("请在 OpenCode 中配置工具权限。"),
                  ] : agent === "codex" ? [
                    msg("侧边聊天是临时分叉，关闭后不保留"),
                    msg("需要你批准的工具请求会显示在侧边聊天中"),
                    msg("支持按已结束的轮次分叉，撤回仅适用于持久化分页会话，不回滚文件"),
                    msg("不使用模型来源配置"),
                  ] : [
                    msg("会话回退：Antigravity 只在自己的终端界面提供 /rewind，没有可供外部界面调用的接口"),
                    msg("按轮次分叉需要 1.5.28 或更高版本并返回消息 ID"),
                    msg("需要你批准的工具请求会显示在侧边聊天中"),
                    msg("不使用模型来源配置"),
                  ]).map((item) => <li key={item}>{item}</li>)}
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
