import { useSyncExternalStore } from "react";

export const uiLanguages = ["zh-CN", "en", "ja", "ko"] as const;
export type UiLanguage = (typeof uiLanguages)[number];
export type LanguagePreference = UiLanguage | "system";
const storageKey = "helm.ui-language";
const listeners = new Set<() => void>();

function valid(value: unknown): value is LanguagePreference {
  return value === "system" || uiLanguages.some(lang => lang === value);
}

function readPreference(): LanguagePreference {
  try {
    const stored = globalThis.localStorage?.getItem(storageKey);
    if (valid(stored)) return stored;
  } catch { /* Storage may be unavailable in the webview. */ }
  return "system";
}

let preference = readPreference();
export function languagePreference() {
  return preference;
}

export function uiLanguage(tag?: string): UiLanguage {
  if (tag === undefined && preference !== "system") return preference;
  const base = (tag ?? globalThis.navigator?.language ?? "").trim().toLowerCase().split(/[-_]/)[0];
  return base === "en" || base === "ja" || base === "ko" ? base : "zh-CN";
}

function publish() {
  if (globalThis.document?.documentElement) document.documentElement.lang = uiLanguage();
  listeners.forEach(notify => notify());
}

export function setLanguagePreference(value: LanguagePreference) {
  if (!valid(value) || value === preference) return;
  preference = value;
  try { globalThis.localStorage?.setItem(storageKey, value); } catch { /* Use in-memory preference. */ }
  publish();
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  publish();
  window.addEventListener("languagechange", publish);
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}

// Changing between system and the same explicit language must also refresh the selector.
const snapshot = () => preference + "/" + uiLanguage();
export function useUiLanguage(): UiLanguage {
  useSyncExternalStore(subscribe, snapshot, snapshot);
  return uiLanguage();
}

type Catalog = Record<string, [string, string, string]>;
const catalogs = import.meta.glob<Catalog>(["./i18n/*.json", "!./i18n/backend*.json"], {
  eager: true, import: "default",
});
const messages = new Map(Object.values(catalogs).flatMap(catalog => Object.entries(catalog)));
const index = { en: 0, ja: 1, ko: 2 } as const;

export function msg(source: string, values?: Record<string, string | number>, tag?: string): string {
  const lang = uiLanguage(tag);
  const text = lang === "zh-CN" ? source : messages.get(source)?.[index[lang]] ?? source;
  if (!values) return text;
  return text.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.hasOwn(values, name) ? String(values[name]) : match);
}
