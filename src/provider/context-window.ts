import { msg } from "../locale";

const CONTEXT_WINDOW_MIN = 16_000;
const CONTEXT_WINDOW_MAX = 10_000_000;

export function parseTokenCount(
  raw: string,
  { min, max, label }: { min: number; max: number; label: string },
): { ok: true; value: number | null } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };

  let value: number;
  if (/^\d+$/.test(trimmed)) {
    value = Number.parseInt(trimmed, 10);
  } else {
    const suffixed = /^(\d+(?:\.\d+)?)([kKmM])$/.exec(trimmed);
    if (!suffixed) {
      return { ok: false, error: msg("{label}格式不正确，可填 200000、200k 或 1m", { label }) };
    }
    const multiplier = suffixed[2].toLowerCase() === "k" ? 1_000 : 1_000_000;
    value = Math.round(Number.parseFloat(suffixed[1]) * multiplier);
  }

  if (!Number.isInteger(value) || value < min || value > max) {
    return { ok: false, error: msg("{label}需在 {min} 到 {max} tokens 之间", { label, min, max }) };
  }
  return { ok: true, value };
}

export function parseContextWindow(raw: string) {
  return parseTokenCount(raw, { min: CONTEXT_WINDOW_MIN, max: CONTEXT_WINDOW_MAX, label: msg("上下文长度") });
}

export function parseAutoCompactWindow(raw: string) {
  return parseTokenCount(raw, { min: 100_000, max: CONTEXT_WINDOW_MAX, label: msg("自动压缩长度") });
}

export function formatTokenSetting(value: number): string {
  if (value >= 1_000_000 && value % 1_000 === 0) return `${value / 1_000_000}M`;
  if (value >= 1_000 && value % 1_000 === 0) return `${value / 1_000}k`;
  return value.toLocaleString("en-US");
}
