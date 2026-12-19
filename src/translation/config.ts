import type { ProviderProfile } from "../bridge/types";
import { msg, uiLanguage } from "../locale";

export const languages = [
  { value: "auto", get label() { return msg("跟随界面语言"); } },
  { value: "zh-CN", label: "简体中文" },
  { value: "zh-TW", label: "繁體中文" },
  { value: "en", label: "English" },
  { value: "ja", label: "日本語" },
  { value: "ko", label: "한국어" },
  { value: "fr", label: "Français" },
  { value: "de", label: "Deutsch" },
  { value: "es", label: "Español" },
  { value: "pt", label: "Português" },
  { value: "ru", label: "Русский" },
] as const;

export const services = {
  get bing() { return msg("Bing 翻译"); },
  get google() { return msg("Google 翻译"); },
  get apple() { return msg("Apple 本机翻译"); },
  get custom() { return msg("自定义模型来源"); },
};

export type TranslationService = keyof typeof services;
type Language = typeof languages[number]["value"];

export interface TranslationSettings {
  enabled: boolean;
  provider: TranslationService;
  targetLanguage: Language;
  profileId?: string;
  model?: string;
  approvedDestination?: string;
}

export interface TranslationTarget {
  provider: TranslationService;
  targetLanguage: Exclude<Language, "auto">;
  profileId?: string;
  profileHost?: string;
  model?: string;
}

export interface TranslationCapabilities {
  appleAvailable: boolean;
  appleLanguages?: string[];
  appleReason?: string;
}

export const defaultTranslation: TranslationSettings = {
  enabled: false, provider: "apple", targetLanguage: "auto",
};

export function readTranslation(value?: Partial<TranslationSettings>): TranslationSettings {
  if (typeof value?.provider !== "string" || !Object.hasOwn(services, value.provider)) return defaultTranslation;
  return {
    enabled: value.enabled === true,
    provider: value.provider,
    targetLanguage: languages.find(l => l.value === value.targetLanguage)?.value ?? "auto",
    profileId: typeof value.profileId === "string" ? value.profileId : undefined,
    model: typeof value.model === "string" ? value.model : undefined,
    approvedDestination: typeof value.approvedDestination === "string" ? value.approvedDestination : undefined,
  };
}

export function translationModels(profile?: ProviderProfile): string[] {
  if (!profile) return [];
  return [...new Set([profile.model, profile.opusModel, profile.sonnetModel, profile.haikuModel, profile.subagentModel]
    .map(model => model?.trim() ?? "").filter(Boolean))];
}

export function destination(settings: TranslationSettings, profile?: ProviderProfile) {
  if (settings.provider !== "custom") return settings.provider;
  if (!profile || profile.id !== settings.profileId || !translationModels(profile).includes(settings.model ?? "")) return null;
  return JSON.stringify([profile.id, profile.host]);
}

export function translationTarget(settings: TranslationSettings, profile?: ProviderProfile): TranslationTarget | null {
  if (!settings.enabled) return null;
  const recipient = destination(settings, profile);
  if (!recipient || (recipient !== "apple" && settings.approvedDestination !== recipient)) return null;
  return {
    provider: settings.provider,
    targetLanguage: settings.targetLanguage === "auto" ? uiLanguage() : settings.targetLanguage,
    ...(settings.provider === "custom" && { profileId: profile?.id, profileHost: profile?.host, model: settings.model }),
  };
}
