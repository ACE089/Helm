import { uiLanguage } from "./locale";

export function relativeTime(ms: number, now: number = Date.now(), tag?: string): string {
  const minutes = Math.floor((now - ms) / 60_000);
  const lang = uiLanguage(tag);
  const rtf = lang !== "zh-CN" ? new Intl.RelativeTimeFormat(lang, { numeric: "auto" }) : null;
  if (minutes < 1) return rtf ? rtf.format(0, "second") : "刚刚";
  if (minutes < 60) return rtf ? rtf.format(-minutes, "minute") : `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return rtf ? rtf.format(-hours, "hour") : `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return rtf ? rtf.format(-days, "day") : `${days} 天前`;
  return new Date(ms).toLocaleDateString(lang);
}

export function formatSeconds(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0.0s";
  if (ms < 9_950) return `${(ms / 1000).toFixed(1)}s`;
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

export function formatTokens(count: number): string {
  return count.toLocaleString(uiLanguage());
}

export function displayPath(path: string, cwd: string): string {
  if (cwd && path.startsWith(`${cwd}/`)) return path.slice(cwd.length + 1);
  return path;
}
