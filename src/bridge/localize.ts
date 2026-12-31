import { uiLanguage } from "../locale";

type Translations = readonly [english: string, japanese: string, korean: string];

const catalogs = import.meta.glob<Record<string, Translations>>("../i18n/backend*.json", {
  eager: true,
  import: "default",
});
const messages = new Map(Object.values(catalogs).flatMap(catalog => Object.entries(catalog)));
const placeholder = /\{([a-zA-Z_][\w]*)\}/g;
const templates = [...messages].flatMap(([source, translations]) => {
  const parts = source.split(placeholder);
  if (parts.length === 1) return [];
  const literals = parts.filter((_, index) => index % 2 === 0);
  const names = parts.filter((_, index) => index % 2 === 1);
  if (!literals.some(Boolean) || literals.slice(1, -1).some(part => !part)) return [];
  return [{ literals, names, translations }];
}).sort((a, b) => b.literals.join("").length - a.literals.join("").length);

function capture(message: string, literals: string[], names: string[]): Map<string, string> | undefined {
  const prefix = literals[0];
  const suffix = literals[literals.length - 1];
  const end = message.length - suffix.length;
  if (end < prefix.length || !message.startsWith(prefix) || !message.endsWith(suffix)) return;
  const values = new Map<string, string>();
  let start = prefix.length;
  // Reserve the suffix and consume separators left to right without backtracking.
  for (let index = 0; index < names.length; index++) {
    const separator = literals[index + 1];
    const last = index === names.length - 1;
    const boundary = last ? end : message.indexOf(separator, start);
    if (boundary < start || boundary + (last ? 0 : separator.length) > end) return;
    const name = names[index];
    const value = message.slice(start, boundary);
    if (values.has(name) && values.get(name) !== value) return;
    values.set(name, value);
    start = boundary + separator.length;
  }
  return values;
}

// The reason inside these messages comes from ClaudeGuard or nested backend checks listed in backend.json too.
const nestedReasonWrappers = new Set([
  "守卫闸门未开放（{reason}），已阻止启动。",
  "守卫闸门未开放（{reason}），已阻止启动 Claude Code 以防泄露。",
  "Guard 闸门关闭，消息不会发出 · {reason}",
  "取出未完成，已保留储藏。请检查工作区：{reason}",
]);

function translate(message: string, index: number, translateReason: boolean): string {
  const exact = messages.get(message);
  if (exact) return exact[index];
  for (const template of templates) {
    const { literals, names, translations } = template;
    const values = capture(message, literals, names);
    if (!values) continue;
    if (translateReason && names.length === 1 && names[0] === "reason" &&
        nestedReasonWrappers.has(literals.join("{reason}"))) {
      values.set("reason", translate(values.get("reason")!, index, false));
    }
    return translations[index].replace(placeholder, (token, name: string) => values.get(name) ?? token);
  }
  return message;
}

export function localizeBackendMessage(message: string, tag?: string): string {
  const language = uiLanguage(tag);
  const index = language === "en" ? 0 : language === "ja" ? 1 : language === "ko" ? 2 : -1;
  return index === -1 ? message : translate(message, index, true);
}

export function localizeBackendError(error: unknown, tag?: string): unknown {
  if (typeof error === "string") return localizeBackendMessage(error, tag);
  if (!error || typeof error !== "object" || error instanceof Error ||
      !("code" in error) || typeof error.code !== "string" ||
      !("message" in error) || typeof error.message !== "string") return error;
  const message = localizeBackendMessage(error.message, tag);
  return message === error.message ? error : { ...error, message };
}
