import { useEffect, useState } from "react";
import { defaultNewChatModelAndEffort, useApp, type TabState } from "../app-store";
import type { UiMode } from "../bridge";
import { findAcpConfigOption, resolveAcpThoughtChoices, resolveEffectiveAcpOptions } from "../chat/acp-thought";
import { resolveComposerPermissionMode } from "../chat/composer-model";
import { codexCollaboration, codexMode } from "../codex";
import { ACP_TURBO_MODE, acpOptionValueLabel, harnessLabel, HARNESSES, hasCapability, isAcp, type HarnessId } from "../harness";
import { msg } from "../locale";
import { resolveCatalogModels } from "../provider/model-catalog";
import { supportsScheduling, type ScheduleRuntime } from "../schedule";
import { getHarnessCatalogEntry, type HarnessCatalogEntry } from "../settings";
import { AcpOptionPill } from "./AcpOptionPill";
import { HarnessIcon } from "./Icons";
import { formatEffortLabel, UnifiedModelEffortPill } from "./ModelEffortPill";
import { PermissionModeIcon, PERMISSION_MODE_META } from "./PermissionModeIcon";
import { PillMenu } from "./PillMenu";

function acpOptions(harness: HarnessId, catalog?: HarnessCatalogEntry, source?: TabState) {
  const { options } = resolveEffectiveAcpOptions({
    harness, live: !!source?.live, liveOptions: source?.chat.acp?.configOptions,
    catalogConfigOptions: catalog?.configOptions, modelCapabilities: catalog?.modelCapabilities,
    defaultMode: catalog?.defaultMode,
  });
  return {
    model: hasCapability(harness, "model.switch") ? findAcpConfigOption(options, "model") : undefined,
    thought: findAcpConfigOption(options, "thought_level"),
    mode: harness === "codex" ? codexMode : findAcpConfigOption(options, "mode"),
  };
}

export function scheduleRuntime(harness: HarnessId, cwd: string, source?: TabState,
  selection?: { model?: string; effort?: string }): ScheduleRuntime {
  const state = useApp.getState();
  const tab = source?.harness === harness ? source : undefined;
  if (!isAcp(harness)) {
    const defaults = tab ?? defaultNewChatModelAndEffort(state);
    const model = selection?.model ?? defaults.model;
    const effort = selection?.effort ?? (selection?.model ? null : defaults.effort);
    const mode = tab ? resolveComposerPermissionMode({ ...tab, cliMode: tab.chat.cliMode }) : state.settings.defaultMode;
    return { harness, model, effort, mode, acpConfig: {} };
  }
  // Snapshot only choices exposed by the chat controls, never plugin settings.
  const { model, thought, mode } = acpOptions(harness, getHarnessCatalogEntry(state.harnessCatalog, harness, cwd), tab);
  const config = tab?.acpConfig ?? state.acpDefaults[harness] ?? {};
  const acpConfig: Record<string, string> = {};
  for (const [category, option] of [
    ["model", model], ["thought_level", thought], ["mode", mode],
    ...(harness === "codex" ? [["collaboration", codexCollaboration] as const] : []),
  ] as const) {
    const live = tab?.live ? findAcpConfigOption(tab.chat.acp?.configOptions, category) : undefined;
    const key = option?.id ?? category;
    // Turbo is a launch flag. The live ACP mode still reports the ordinary mode.
    const turbo = category === "mode" && harness === "antigravity" && tab?.live && tab.acpSkipPermissions;
    const value = turbo ? ACP_TURBO_MODE :
      live?.currentValue ?? config[key] ?? (harness === "codex" && category === "mode" ? "review" : "");
    if (value) acpConfig[key] = value;
  }
  if (selection?.model) {
    acpConfig[model?.id ?? "model"] = selection.model;
    delete acpConfig[thought?.id ?? "thought_level"];
  }
  if (selection?.effort) acpConfig[thought?.id ?? "thought_level"] = selection.effort;
  return { harness, model: null, effort: null, mode: "default", acpConfig };
}

export function ScheduleRuntimePicker({ runtime, cwd, onChange }: {
  runtime: ScheduleRuntime;
  cwd: string;
  onChange: (runtime: ScheduleRuntime) => void;
}) {
  const [open, setOpen] = useState(false);
  const statuses = useApp(s => s.harnessStatuses);
  const guardEnabled = useApp(s => s.guardEnabled);
  const localClaudeBin = useApp(s => s.localClaudeBin);
  const lastInit = useApp(s => s.lastInit);
  const initModelCache = useApp(s => s.initModelCache);
  const provider = useApp(s => s.provider);
  const { harness, acpConfig } = runtime;
  const catalog = useApp(s => getHarnessCatalogEntry(s.harnessCatalog, harness, cwd));
  useEffect(() => {
    if (cwd && isAcp(harness) && supportsScheduling(harness)) {
      void useApp.getState().refreshHarnessModels(harness, false, cwd);
    }
  }, [cwd, harness]);

  const acp = isAcp(harness);
  const { model, thought, mode } = acpOptions(harness, catalog);
  const modelKey = model?.id ?? "model";
  const thoughtKey = thought?.id ?? "thought_level";
  const claudeModels = acp ? [] : resolveCatalogModels({ lastInit, initModelCache, provider, guardEnabled });
  const models = acp ? (model?.options ?? []).map(item => ({ value: item.value, label: item.name, description: item.description ?? undefined }))
    : claudeModels.map(item => ({ value: item.value, label: item.displayName, description: item.description ?? undefined }));
  const modelValue = acp ? acpConfig[modelKey] ?? model?.currentValue : runtime.model ?? "default";
  const selected = models.find(item => item.value === modelValue);
  const effort = (acp ? acpConfig[thoughtKey] : runtime.effort) ?? "";
  const efforts = acp ? resolveAcpThoughtChoices({
    modelValue, modelName: selected?.label, rawThoughtOption: thought,
    modelCapabilities: catalog?.modelCapabilities, thoughtLevelsByModel: catalog?.thoughtLevelsByModel,
    allowRawForUnknownModel: !["pi", "opencode", "kimi"].includes(harness),
  }).map(item => ({ value: item.value, label: formatEffortLabel(item.value, item.name) }))
    : (claudeModels.find(item => item.value === modelValue)?.supportedEffortLevels ?? [])
        .map(value => ({ value, label: formatEffortLabel(value) }));
  const setOption = (key: string, value: string) => {
    const next = { ...acpConfig, [key]: value };
    if (key === modelKey) delete next[thoughtKey];
    if (!value) delete next[key];
    onChange({ ...runtime, acpConfig: next });
  };
  const permission = PERMISSION_MODE_META.find(item => item.value === runtime.mode)!;

  return (
    <div className="flex flex-wrap items-center gap-0.5">
      <PillMenu icon={<HarnessIcon id={harness} size={14} />} label={harnessLabel(harness)} value={harness}
        ariaLabel={msg("运行环境")}
        options={HARNESSES.filter(item => supportsScheduling(item.id)).map(item => {
          const disabled = item.id === "claude" ? guardEnabled === false && localClaudeBin === null : statuses[item.id]?.installed === false;
          return { value: item.id, label: item.label, icon: <HarnessIcon id={item.id} size={14} />,
            disabled, description: disabled ? msg("未安装") : undefined };
        })}
        onChange={value => onChange(scheduleRuntime(value as HarnessId, cwd))} />
      {!acp ? (
        <PillMenu icon={<PermissionModeIcon mode={runtime.mode} size={14} />} label={permission.label}
          value={runtime.mode} warn={permission.warn}
          options={PERMISSION_MODE_META.map(item => ({ ...item, icon: <PermissionModeIcon mode={item.value} size={16} /> }))}
          onChange={value => onChange({ ...runtime, mode: value as UiMode })} />
      ) : mode && (
        <AcpOptionPill harness={harness} option={mode} value={acpConfig[mode.id] ?? mode.currentValue}
          includeTurbo={harness === "antigravity"}
          allowFollowCli={harness === "kimi"} followingCli={harness === "kimi" && !acpConfig[mode.id]}
          onChange={value => setOption(mode.id, value)} />
      )}
      {harness === "codex" && (
        <AcpOptionPill harness={harness} option={codexCollaboration}
          value={acpConfig.collaboration ?? codexCollaboration.currentValue}
          onChange={value => setOption("collaboration", value)} />
      )}
      <div className="ml-auto min-w-0">
        {(models.length > 0 || effort || modelValue) && (
          <UnifiedModelEffortPill modelLabel={selected?.label || modelValue || msg("跟随 CLI")}
            modelValue={modelValue} modelOptions={models}
            onModelChange={value => acp ? setOption(modelKey, value) : onChange({ ...runtime, model: value, effort: null })}
            effortLabel={effort ? (thought ? acpOptionValueLabel(thought, effort) : formatEffortLabel(effort)) : undefined}
            effortValue={effort}
            effortOptions={efforts.length ? [{ value: "", label: msg("默认") }, ...efforts.filter(item => item.value)] : []}
            onEffortChange={value => acp ? setOption(thoughtKey, value) : onChange({ ...runtime, effort: value || null })}
            onEffortReset={() => acp ? setOption(thoughtKey, "") : onChange({ ...runtime, effort: null })}
            effortResetDisabled={!effort}
            open={open} onOpenChange={setOpen} />
        )}
      </div>
    </div>
  );
}

export function ScheduleRuntimeSummary({ runtime, cwd, liveTab }: {
  runtime: ScheduleRuntime;
  cwd: string;
  liveTab?: TabState;
}) {
  const lastInit = useApp(s => s.lastInit);
  const initModelCache = useApp(s => s.initModelCache);
  const provider = useApp(s => s.provider);
  const guardEnabled = useApp(s => s.guardEnabled);
  const { harness, acpConfig } = runtime;
  const catalog = useApp(s => getHarnessCatalogEntry(s.harnessCatalog, harness, cwd));
  const acp = isAcp(harness);
  const { model, thought, mode } = acpOptions(harness, catalog, liveTab);
  const modelKey = model?.id ?? "model";
  const thoughtKey = thought?.id ?? "thought_level";
  const claudeModels = acp ? [] : resolveCatalogModels({
    tabInit: liveTab?.chat.init,
    lastInit,
    initModelCache,
    provider,
    guardEnabled,
  });
  const modelValue = acp ? (acpConfig[modelKey] ?? model?.currentValue ?? "") : (runtime.model ?? "default");
  const modelLabel = acp
    ? (model?.options.find(item => item.value === modelValue)?.name || modelValue)
    : (claudeModels.find(item => item.value === modelValue)?.displayName || (modelValue === "default" ? "" : modelValue));
  const effortValue = (acp ? acpConfig[thoughtKey] : runtime.effort) ?? "";
  const effortLabel = effortValue
    ? (thought ? acpOptionValueLabel(thought, effortValue) : formatEffortLabel(effortValue))
    : "";
  const permission = !acp ? PERMISSION_MODE_META.find(item => item.value === runtime.mode) : undefined;
  const acpModeValue = acp && mode ? (acpConfig[mode.id] ?? acpConfig.mode ?? mode.currentValue) : "";
  const acpModeLabel = acp && mode
    ? (harness === "kimi" && !acpModeValue ? msg("跟随 CLI") : acpOptionValueLabel(mode, acpModeValue, harness))
    : "";
  const modeWarn = !acp
    ? Boolean(permission?.warn)
    : (harness === "codex" && acpModeValue === "full") ||
      (harness === "kimi" && acpModeValue === "auto") ||
      acpModeValue === ACP_TURBO_MODE ||
      acpModeValue === "bypass-permissions";
  const modelText = [modelLabel, effortLabel].filter(Boolean).join(" · ");

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 px-1.5 text-ui-sm text-muted">
      <span className="inline-flex items-center gap-1.5 font-medium text-ink/90">
        <HarnessIcon id={harness} size={14} />
        <span>{harnessLabel(harness)}</span>
      </span>
      {!acp && permission ? (
        <span className={`inline-flex items-center gap-1 ${modeWarn ? "text-warn" : ""}`}>
          <PermissionModeIcon mode={runtime.mode} size={13} />
          <span>{permission.label}</span>
        </span>
      ) : acpModeLabel ? (
        <span className={modeWarn ? "text-warn" : ""}>{acpModeLabel}</span>
      ) : null}
      {modelText && <span className="min-w-0 truncate">{modelText}</span>}
      <span className="ml-auto shrink-0 text-ui-xs text-subtle">{msg("沿用当前会话设置")}</span>
    </div>
  );
}
