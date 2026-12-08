const CONTEXT_WINDOW_MIN = 16_000;
const CONTEXT_WINDOW_MAX = 10_000_000;

export function parseContextWindow(
  raw: string,
): { ok: true; value: number | null } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };

  let value: number;
  if (/^\d+$/.test(trimmed)) {
    value = Number.parseInt(trimmed, 10);
  } else {
    const suffixed = /^(\d+(?:\.\d+)?)([kKmM])$/.exec(trimmed);
    if (!suffixed) {
      return { ok: false, error: "上下文长度格式不正确，可填 200000、200k 或 1m" };
    }
    const multiplier = suffixed[2].toLowerCase() === "k" ? 1_000 : 1_000_000;
    value = Math.round(Number.parseFloat(suffixed[1]) * multiplier);
  }

  if (!Number.isInteger(value) || value < CONTEXT_WINDOW_MIN || value > CONTEXT_WINDOW_MAX) {
    return { ok: false, error: "上下文长度需在 16000 到 10000000 tokens 之间" };
  }
  return { ok: true, value };
}
