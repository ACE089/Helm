import { uiLanguage } from "./locale";

export function relativeTime(ms: number, now: number = Date.now(), tag?: string): string {
  const minutes = Math.floor((now - ms) / 60_000);
  const english = uiLanguage(tag) === "en";
  const rtf = english ? new Intl.RelativeTimeFormat("en", { numeric: "auto" }) : null;
  if (minutes < 1) return rtf ? rtf.format(0, "second") : "刚刚";
  if (minutes < 60) return rtf ? rtf.format(-minutes, "minute") : `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return rtf ? rtf.format(-hours, "hour") : `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return rtf ? rtf.format(-days, "day") : `${days} 天前`;
  return new Date(ms).toLocaleDateString();
}

export function formatSeconds(ms: number): string {
  return ms < 10_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 1000)}s`;
}

export function formatTokens(count: number): string {
  return count.toLocaleString();
}

export function displayPath(path: string, cwd: string): string {
  if (cwd && path.startsWith(`${cwd}/`)) return path.slice(cwd.length + 1);
  return path;
}
