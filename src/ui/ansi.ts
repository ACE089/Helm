export interface AnsiSpan {
  text: string;
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
}

const ANSI_16_FG: Record<number, string> = {
  30: "#6e7681",
  31: "#e5534b",
  32: "#3fb950",
  33: "#d29922",
  34: "#58a6ff",
  35: "#bc8cff",
  36: "#39c5cf",
  37: "#b1bac4",
  90: "#8b949e",
  91: "#ff7b72",
  92: "#56d364",
  93: "#e3b341",
  94: "#79c0ff",
  95: "#d2a8ff",
  96: "#56d4dd",
  97: "#f0f6fc",
};

const ANSI_16_BG: Record<number, string> = {
  40: "rgba(110,118,129,0.22)",
  41: "rgba(229,83,75,0.22)",
  42: "rgba(63,185,80,0.22)",
  43: "rgba(210,153,34,0.22)",
  44: "rgba(88,166,255,0.22)",
  45: "rgba(188,140,255,0.22)",
  46: "rgba(57,197,207,0.22)",
  47: "rgba(177,186,196,0.22)",
  100: "rgba(139,148,158,0.25)",
  101: "rgba(255,123,114,0.25)",
  102: "rgba(86,211,100,0.25)",
  103: "rgba(227,179,65,0.25)",
  104: "rgba(121,192,255,0.25)",
  105: "rgba(210,168,255,0.25)",
  106: "rgba(86,212,221,0.25)",
  107: "rgba(240,246,252,0.25)",
};

function color256(n: number): string | undefined {
  if (n < 0 || n > 255) return undefined;
  if (n < 8) return ANSI_16_FG[30 + n];
  if (n < 16) return ANSI_16_FG[90 + (n - 8)];
  if (n < 232) {
    const idx = n - 16;
    const r = Math.floor(idx / 36);
    const g = Math.floor((idx % 36) / 6);
    const b = idx % 6;
    const chan = (v: number) => (v === 0 ? 0 : 55 + v * 40);
    return `rgb(${chan(r)},${chan(g)},${chan(b)})`;
  }
  const gray = 8 + (n - 232) * 10;
  return `rgb(${gray},${gray},${gray})`;
}

/**
 * Collapses standalone `\r` carriage-return line overwrites (used by cargo/pnpm progress bars)
 * while preserving `\r\n` newlines.
 */
export function normalizeCarriageReturns(input: string): string {
  if (!input.includes("\r")) return input;
  const normalized = input.replace(/\r\n/g, "\n");
  if (!normalized.includes("\r")) return normalized;
  return normalized
    .split("\n")
    .map((line) => {
      if (!line.includes("\r")) return line;
      const segments = line.split("\r");
      let current = "";
      for (const seg of segments) {
        if (!seg) continue;
        current = seg + current.slice(seg.length);
      }
      return current;
    })
    .join("\n");
}

export function stripAnsi(input: string): string {
  return normalizeCarriageReturns(input)
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
}

// Matches OSC sequences or CSI sequences.
const ESC_RE = /\u001b(?:\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\[([0-?]*)([ -/]*)([@-~]))/g;

export function parseAnsi(raw: string): AnsiSpan[] {
  const input = normalizeCarriageReturns(raw);
  if (!input) return [];
  const spans: AnsiSpan[] = [];
  let fg: string | undefined;
  let bg: string | undefined;
  let bold = false;
  let dim = false;
  let italic = false;
  let underline = false;

  const pushText = (text: string) => {
    if (!text) return;
    const prev = spans.at(-1);
    if (
      prev &&
      prev.fg === fg &&
      prev.bg === bg &&
      Boolean(prev.bold) === bold &&
      Boolean(prev.dim) === dim &&
      Boolean(prev.italic) === italic &&
      Boolean(prev.underline) === underline
    ) {
      prev.text += text;
      return;
    }
    const span: AnsiSpan = { text };
    if (fg) span.fg = fg;
    if (bg) span.bg = bg;
    if (bold) span.bold = true;
    if (dim) span.dim = true;
    if (italic) span.italic = true;
    if (underline) span.underline = true;
    spans.push(span);
  };

  let lastIndex = 0;
  ESC_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ESC_RE.exec(input)) !== null) {
    if (match.index > lastIndex) {
      pushText(input.slice(lastIndex, match.index));
    }
    lastIndex = ESC_RE.lastIndex;
    const paramsStr = match[1];
    const finalByte = match[3];
    if (finalByte !== "m") continue;

    const codes = !paramsStr ? [0] : paramsStr.split(";").map((part) => (part === "" ? 0 : Number(part)));
    for (let i = 0; i < codes.length; i += 1) {
      const code = codes[i];
      if (!Number.isFinite(code)) continue;
      if (code === 0) {
        fg = undefined;
        bg = undefined;
        bold = false;
        dim = false;
        italic = false;
        underline = false;
      } else if (code === 1) bold = true;
      else if (code === 2) dim = true;
      else if (code === 3) italic = true;
      else if (code === 4) underline = true;
      else if (code === 22) {
        bold = false;
        dim = false;
      } else if (code === 23) italic = false;
      else if (code === 24) underline = false;
      else if (code === 39) fg = undefined;
      else if (code === 49) bg = undefined;
      else if (ANSI_16_FG[code]) fg = ANSI_16_FG[code];
      else if (ANSI_16_BG[code]) bg = ANSI_16_BG[code];
      else if (code === 38 || code === 48) {
        const isFg = code === 38;
        const mode = codes[i + 1];
        if (mode === 5 && i + 2 < codes.length) {
          const c = color256(codes[i + 2]);
          if (isFg) fg = c;
          else bg = c;
          i += 2;
        } else if (mode === 2 && i + 4 < codes.length) {
          const r = Math.max(0, Math.min(255, codes[i + 2] || 0));
          const g = Math.max(0, Math.min(255, codes[i + 3] || 0));
          const b = Math.max(0, Math.min(255, codes[i + 4] || 0));
          const rgb = `rgb(${r},${g},${b})`;
          if (isFg) fg = rgb;
          else bg = rgb;
          i += 4;
        }
      }
    }
  }
  if (lastIndex < input.length) {
    pushText(input.slice(lastIndex));
  }
  return spans;
}
