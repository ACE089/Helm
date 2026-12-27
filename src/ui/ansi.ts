export interface AnsiSpan {
  text: string;
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
}

interface AnsiStyle {
  fg?: string;
  bg?: string;
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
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

const ANSI_FG_VAR_MAP: Record<string, string> = Object.fromEntries(
  Object.entries(ANSI_16_FG).map(([code, hex]) => [hex, `var(--ansi-fg-${code}, ${hex})`]),
);

const ANSI_BG_VAR_MAP: Record<string, string> = Object.fromEntries(
  Object.entries(ANSI_16_BG).map(([code, rgba]) => [rgba, `var(--ansi-bg-${code}, ${rgba})`]),
);

export function ansiCssColor(color: string | undefined, kind: "fg" | "bg"): string | undefined {
  if (!color) return undefined;
  return kind === "fg" ? (ANSI_FG_VAR_MAP[color] ?? color) : (ANSI_BG_VAR_MAP[color] ?? color);
}

function emptyStyle(): AnsiStyle {
  return {
    fg: undefined,
    bg: undefined,
    bold: false,
    dim: false,
    italic: false,
    underline: false,
  };
}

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

function applySgr(style: AnsiStyle, paramsStr: string | undefined): void {
  const codes = !paramsStr ? [0] : paramsStr.split(";").map((part) => (part === "" ? 0 : Number(part)));
  for (let i = 0; i < codes.length; i += 1) {
    const code = codes[i];
    if (!Number.isFinite(code)) continue;
    if (code === 0) {
      style.fg = undefined;
      style.bg = undefined;
      style.bold = false;
      style.dim = false;
      style.italic = false;
      style.underline = false;
    } else if (code === 1) style.bold = true;
    else if (code === 2) style.dim = true;
    else if (code === 3) style.italic = true;
    else if (code === 4) style.underline = true;
    else if (code === 22) {
      style.bold = false;
      style.dim = false;
    } else if (code === 23) style.italic = false;
    else if (code === 24) style.underline = false;
    else if (code === 39) style.fg = undefined;
    else if (code === 49) style.bg = undefined;
    else if (ANSI_16_FG[code]) style.fg = ANSI_16_FG[code];
    else if (ANSI_16_BG[code]) style.bg = ANSI_16_BG[code];
    else if (code === 38 || code === 48) {
      const isFg = code === 38;
      const mode = codes[i + 1];
      if (mode === 5 && i + 2 < codes.length) {
        const c = color256(codes[i + 2]);
        if (isFg) style.fg = c;
        else style.bg = c;
        i += 2;
      } else if (mode === 2 && i + 4 < codes.length) {
        const r = Math.max(0, Math.min(255, codes[i + 2] || 0));
        const g = Math.max(0, Math.min(255, codes[i + 3] || 0));
        const b = Math.max(0, Math.min(255, codes[i + 4] || 0));
        const rgb = `rgb(${r},${g},${b})`;
        if (isFg) style.fg = rgb;
        else style.bg = rgb;
        i += 4;
      }
    }
  }
}

// Matches OSC sequences or CSI sequences.
const ESC_RE = /\u001b(?:\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\[([0-?]*)([ -/]*)([@-~]))/g;
// Matches carriage returns, OSC sequences, or CSI sequences within a single line.
const LINE_TOKEN_RE = /\r|\u001b(?:\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\[([0-?]*)([ -/]*)([@-~]))/g;
const ERASE_LINE_RE = /\u001b\[[0-2]?K/;

function pushStyledText(spans: AnsiSpan[], text: string, style: AnsiStyle): void {
  if (!text) return;
  const prev = spans.at(-1);
  if (
    prev &&
    prev.fg === style.fg &&
    prev.bg === style.bg &&
    Boolean(prev.bold) === style.bold &&
    Boolean(prev.dim) === style.dim &&
    Boolean(prev.italic) === style.italic &&
    Boolean(prev.underline) === style.underline
  ) {
    prev.text += text;
    return;
  }
  const span: AnsiSpan = { text };
  if (style.fg) span.fg = style.fg;
  if (style.bg) span.bg = style.bg;
  if (style.bold) span.bold = true;
  if (style.dim) span.dim = true;
  if (style.italic) span.italic = true;
  if (style.underline) span.underline = true;
  spans.push(span);
}

/**
 * Collapses standalone `\r` carriage-return line overwrites and CSI `K` line-erase
 * commands (used by cargo/pnpm/vitest progress bars) without splitting ANSI escape
 * sequences or eating `\r\n` newlines.
 */
export function normalizeCarriageReturns(input: string): string {
  if (!input.includes("\r") && !ERASE_LINE_RE.test(input)) return input;
  const normalized = input.replace(/\r\n/g, "\n");
  if (!normalized.includes("\r") && !ERASE_LINE_RE.test(normalized)) return normalized;
  return normalized
    .split("\n")
    .map((line) => {
      if (!line.includes("\r") && !ERASE_LINE_RE.test(line)) return line;
      const cells: { ch: string; prefix: string }[] = [];
      let pendingPrefix = "";
      let trailingEscapes = "";
      let cursor = 0;

      const writePlain = (plain: string) => {
        for (const ch of plain) {
          while (cells.length < cursor) cells.push({ ch: " ", prefix: "" });
          const cell = { ch, prefix: pendingPrefix };
          pendingPrefix = "";
          if (cursor < cells.length) cells[cursor] = cell;
          else cells.push(cell);
          cursor += 1;
        }
      };

      let lastIndex = 0;
      LINE_TOKEN_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = LINE_TOKEN_RE.exec(line)) !== null) {
        if (match.index > lastIndex) {
          writePlain(line.slice(lastIndex, match.index));
        }
        lastIndex = LINE_TOKEN_RE.lastIndex;
        const token = match[0];
        if (token === "\r") {
          cursor = 0;
          continue;
        }
        const finalByte = match[3];
        if (finalByte === "K") {
          const paramsStr = match[1];
          const mode = paramsStr ? Number(paramsStr.split(";")[0]) : 0;
          if (mode === 2) {
            cells.length = 0;
          } else if (mode === 1) {
            const end = Math.min(cursor + 1, cells.length);
            for (let k = 0; k < end; k += 1) cells[k] = { ch: " ", prefix: "" };
          } else {
            if (cursor < cells.length) cells.length = cursor;
          }
          continue;
        }
        // Preserve SGR/escape sequences as zero-width prefixes without splitting them.
        pendingPrefix += token;
      }
      if (lastIndex < line.length) {
        writePlain(line.slice(lastIndex));
      }
      trailingEscapes = pendingPrefix;
      return cells.map((c) => c.prefix + c.ch).join("") + trailingEscapes;
    })
    .join("\n");
}

export function stripAnsi(input: string): string {
  return parseAnsi(input)
    .map((span) => span.text)
    .join("");
}

export function parseAnsi(raw: string): AnsiSpan[] {
  if (!raw) return [];
  const normalized = raw.replace(/\r\n/g, "\n");
  const spans: AnsiSpan[] = [];
  const style = emptyStyle();
  const lines = normalized.split("\n");

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx];
    const hasLineControl = line.includes("\r") || ERASE_LINE_RE.test(line);

    if (!hasLineControl) {
      let lastIndex = 0;
      ESC_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = ESC_RE.exec(line)) !== null) {
        if (match.index > lastIndex) {
          pushStyledText(spans, line.slice(lastIndex, match.index), style);
        }
        lastIndex = ESC_RE.lastIndex;
        if (match[3] === "m") {
          applySgr(style, match[1]);
        }
      }
      if (lastIndex < line.length) {
        pushStyledText(spans, line.slice(lastIndex), style);
      }
    } else {
      const cells: { ch: string; style: AnsiStyle }[] = [];
      let cursor = 0;

      const writePlain = (plain: string) => {
        for (const ch of plain) {
          while (cells.length < cursor) cells.push({ ch: " ", style: emptyStyle() });
          const snap: AnsiStyle = { ...style };
          if (cursor < cells.length) cells[cursor] = { ch, style: snap };
          else cells.push({ ch, style: snap });
          cursor += 1;
        }
      };

      let lastIndex = 0;
      LINE_TOKEN_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = LINE_TOKEN_RE.exec(line)) !== null) {
        if (match.index > lastIndex) {
          writePlain(line.slice(lastIndex, match.index));
        }
        lastIndex = LINE_TOKEN_RE.lastIndex;
        const token = match[0];
        if (token === "\r") {
          cursor = 0;
          continue;
        }
        const finalByte = match[3];
        if (finalByte === "m") {
          applySgr(style, match[1]);
        } else if (finalByte === "K") {
          const paramsStr = match[1];
          const mode = paramsStr ? Number(paramsStr.split(";")[0]) : 0;
          if (mode === 2) {
            cells.length = 0;
          } else if (mode === 1) {
            const end = Math.min(cursor + 1, cells.length);
            for (let k = 0; k < end; k += 1) cells[k] = { ch: " ", style: emptyStyle() };
          } else {
            if (cursor < cells.length) cells.length = cursor;
          }
        }
      }
      if (lastIndex < line.length) {
        writePlain(line.slice(lastIndex));
      }

      for (const cell of cells) {
        pushStyledText(spans, cell.ch, cell.style);
      }
    }

    if (lineIdx < lines.length - 1) {
      pushStyledText(spans, "\n", style);
    }
  }

  return spans;
}
