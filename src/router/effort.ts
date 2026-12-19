import type { AppState } from "../app-store";
import type { AcpConfigChoice, AcpConfigOption } from "../bridge/types";
import { clampThoughtLevel, resolveAcpThoughtChoices, sortThoughtLevels } from "../chat/acp-thought";
import { EFFORT_LABELS, type HarnessId } from "../harness";
import { msg } from "../locale";
import { resolveCatalogModels } from "../provider/model-catalog";

export type RouterEffortState = Pick<AppState, "harnessCatalog" | "lastInit" | "initModelCache" | "provider">;
export type RouterEffortOption = { value: string; label: string; description?: string };

const THOUGHT_CONFIG_IDS = new Set(["thought_level", "reasoning_effort", "effort"]);

function label(level: string, fallback?: string) {
  const key = level.trim().toLowerCase();
  switch (key) {
    case "none": return msg("无");
    case "low": return msg("低");
    case "medium": return msg("中");
    case "high": return msg("高");
    case "xhigh": return msg("超高");
    case "max": return msg("最大");
    case "ultra": return msg("极高");
    case "persistent": return msg("持续");
    default: return EFFORT_LABELS[key] ?? fallback ?? level;
  }
}

function category(option: AcpConfigOption) {
  return (option.category ?? option.id).trim().toLowerCase();
}

function modelOption(options: readonly AcpConfigOption[]) {
  return options.find((option) => category(option) === "model");
}

function thoughtOption(options: readonly AcpConfigOption[]) {
  return options.find((option) => THOUGHT_CONFIG_IDS.has(category(option)));
}

function claudeEffortOptions(state: RouterEffortState, model: string): RouterEffortOption[] {
  const models = resolveCatalogModels(state);
  const selected = models.find((item) => item.value === (model || "default")) ??
    models.find((item) => item.value === "default") ?? models[0];
  return sortThoughtLevels(selected?.supportedEffortLevels ?? [])
    .map((level) => ({ value: level, label: label(level) }));
}

export function effortOptionsFor(state: RouterEffortState, harness: HarnessId, model: string): RouterEffortOption[] {
  if (harness === "claude") return claudeEffortOptions(state, model);

  const catalog = state.harnessCatalog[harness];
  const configOptions = catalog?.configOptions ?? [];
  const modelOpt = modelOption(configOptions);
  const thoughtOpt = thoughtOption(configOptions);
  const modelValue = model || modelOpt?.currentValue;
  const modelChoice = modelOpt?.options.find((option) => option.value === modelValue);
  const choices = resolveAcpThoughtChoices({
    modelValue,
    modelName: modelChoice?.name,
    rawThoughtOption: thoughtOpt,
    modelCapabilities: catalog?.modelCapabilities,
    thoughtLevelsByModel: catalog?.thoughtLevelsByModel,
  });
  return choices.map((choice) => ({
    value: choice.value,
    label: label(choice.value, choice.name),
    ...(choice.description ? { description: choice.description } : {}),
  }));
}

export function resolveRouterEffort(
  state: RouterEffortState,
  harness: HarnessId,
  model: string,
  requested: string | undefined,
): string {
  const wanted = requested?.trim() ?? "";
  if (!wanted) return "";
  const values = effortOptionsFor(state, harness, model).map((option) => option.value);
  if (!values.length) return "";
  if (values.includes(wanted)) return wanted;
  return clampThoughtLevel(wanted, values) ?? "";
}

export function acpRouterConfigKeys(state: RouterEffortState, harness: HarnessId) {
  const options = state.harnessCatalog[harness]?.configOptions ?? [];
  return {
    modelKey: modelOption(options)?.id ?? "model",
    thoughtKey: thoughtOption(options)?.id ?? "thought_level",
  };
}

export function acpRouterInitialConfig(
  state: RouterEffortState,
  harness: HarnessId,
  model: string,
  requestedEffort: string | undefined,
): AcpConfigChoice[] {
  const { modelKey, thoughtKey } = acpRouterConfigKeys(state, harness);
  const initial: AcpConfigChoice[] = [];
  if (model) initial.push({ configId: modelKey, value: model });
  const effort = resolveRouterEffort(state, harness, model, requestedEffort);
  if (effort) initial.push({ configId: thoughtKey, value: effort });
  return initial;
}
