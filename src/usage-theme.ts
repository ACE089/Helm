import { msg } from "./locale";

export type UsagePaletteId = "slate" | "ink" | "emerald" | "terracotta";
export type UsageColorMode = "light" | "dark";
export type UsageColorKey = "page" | "card" | "bar" | "barHot" | "line" | "ok";

export type UsagePaletteColors = {
  page: string;
  card: string;
  border: string;
  segBg: string;
  segActive: string;
  bar: string;
  barHot: string;
  line: string;
  grid: string;
  ok: string;
  heat: [string, string, string, string, string];
  cats: [string, string, string, string, string, string];
  cacheBar: [string, string, string, string];
};

export type UsagePalettePreset = {
  id: UsagePaletteId;
  name: string;
  badge: string;
  light: UsagePaletteColors;
  dark: UsagePaletteColors;
};

export type UsageThemeConfig = {
  preset: UsagePaletteId;
  overrides: {
    light: Partial<Record<UsageColorKey, string>>;
    dark: Partial<Record<UsageColorKey, string>>;
  };
};

export const USAGE_COLOR_FIELDS: { key: UsageColorKey; label: string }[] = [
  { key: "page", get label() { return msg("底色"); } },
  { key: "card", get label() { return msg("卡片"); } },
  { key: "bar", get label() { return msg("柱条"); } },
  { key: "barHot", get label() { return msg("高亮"); } },
  { key: "line", get label() { return msg("均线"); } },
  { key: "ok", get label() { return msg("节省"); } },
];

export const USAGE_PRESETS: UsagePalettePreset[] = [
  {
    id: "slate",
    get name() { return msg("清透石板蓝"); },
    get badge() { return msg("默认"); },
    light: {
      page: "#f7f8fa",
      card: "#ffffff",
      border: "#e8ebf0",
      segBg: "#f1f3f6",
      segActive: "#ffffff",
      bar: "#dce3ee",
      barHot: "#3b82f6",
      line: "#2563eb",
      grid: "rgb(15 23 42 / 0.065)",
      ok: "#16a34a",
      heat: ["#eff2f6", "#dbeafe", "#93c5fd", "#3b82f6", "#1d4ed8"],
      cats: ["#3b82f6", "#8b5cf6", "#10b981", "#f59e0b", "#ec4899", "#cbd5e1"],
      cacheBar: ["#3b82f6", "#10b981", "#f59e0b", "#94a3b8"],
    },
    dark: {
      page: "#111215",
      card: "#18191e",
      border: "#262830",
      segBg: "#22242c",
      segActive: "#2f323d",
      bar: "#2c3342",
      barHot: "#60a5fa",
      line: "#60a5fa",
      grid: "rgb(255 255 255 / 0.075)",
      ok: "#34d399",
      heat: ["#21242c", "#1e3a5f", "#1d4ed8", "#3b82f6", "#93c5fd"],
      cats: ["#60a5fa", "#a78bfa", "#34d399", "#fbbf24", "#f472b6", "#4b5563"],
      cacheBar: ["#60a5fa", "#34d399", "#fbbf24", "#64748b"],
    },
  },
  {
    id: "ink",
    get name() { return msg("极简墨黑"); },
    get badge() { return msg("原生"); },
    light: {
      page: "#fafafa",
      card: "#ffffff",
      border: "#e4e4e7",
      segBg: "#f4f4f5",
      segActive: "#ffffff",
      bar: "#e4e4e7",
      barHot: "#18181b",
      line: "#18181b",
      grid: "rgb(9 9 11 / 0.065)",
      ok: "#15803d",
      heat: ["#f4f4f5", "#d4d4d8", "#a1a1aa", "#52525b", "#18181b"],
      cats: ["#18181b", "#52525b", "#0d9488", "#b45309", "#6366f1", "#d4d4d8"],
      cacheBar: ["#18181b", "#71717a", "#a1a1aa", "#d4d4d8"],
    },
    dark: {
      page: "#0d0d0f",
      card: "#161619",
      border: "#27272a",
      segBg: "#202024",
      segActive: "#2e2e34",
      bar: "#2c2c31",
      barHot: "#f4f4f5",
      line: "#e4e4e7",
      grid: "rgb(255 255 255 / 0.075)",
      ok: "#34d399",
      heat: ["#222226", "#3f3f46", "#71717a", "#a1a1aa", "#f4f4f5"],
      cats: ["#f4f4f5", "#a1a1aa", "#2dd4bf", "#f59e0b", "#818cf8", "#52525b"],
      cacheBar: ["#e4e4e7", "#71717a", "#52525b", "#3f3f46"],
    },
  },
  {
    id: "emerald",
    get name() { return msg("森林翠绿"); },
    get badge() { return msg("清爽"); },
    light: {
      page: "#f7faf8",
      card: "#ffffff",
      border: "#e3ebe6",
      segBg: "#eff4f1",
      segActive: "#ffffff",
      bar: "#d5e7dd",
      barHot: "#059669",
      line: "#047857",
      grid: "rgb(15 23 42 / 0.065)",
      ok: "#059669",
      heat: ["#eef3f0", "#c6f0d8", "#6ee7b7", "#10b981", "#047857"],
      cats: ["#10b981", "#0ea5e9", "#6366f1", "#f59e0b", "#ec4899", "#cbd5e1"],
      cacheBar: ["#10b981", "#0ea5e9", "#f59e0b", "#94a3b8"],
    },
    dark: {
      page: "#0f1311",
      card: "#161c19",
      border: "#232e28",
      segBg: "#1d2621",
      segActive: "#29362f",
      bar: "#23352c",
      barHot: "#34d399",
      line: "#34d399",
      grid: "rgb(255 255 255 / 0.075)",
      ok: "#34d399",
      heat: ["#1c2420", "#134e38", "#059669", "#10b981", "#6ee7b7"],
      cats: ["#34d399", "#38bdf8", "#818cf8", "#fbbf24", "#f472b6", "#475569"],
      cacheBar: ["#34d399", "#38bdf8", "#fbbf24", "#64748b"],
    },
  },
  {
    id: "terracotta",
    get name() { return msg("暖砂陶土"); },
    get badge() { return msg("纸感"); },
    light: {
      page: "#f6f4ef",
      card: "#fffefb",
      border: "#e8e3d9",
      segBg: "#efebe3",
      segActive: "#fffefb",
      bar: "#e6dfd3",
      barHot: "#c96442",
      line: "#b45334",
      grid: "rgb(31 29 26 / 0.065)",
      ok: "#2f7d57",
      heat: ["#efece5", "#f3d7c8", "#e4aa8d", "#d17a54", "#a84829"],
      cats: ["#c96442", "#4c7a6b", "#587296", "#c6923a", "#8e7396", "#cdc6ba"],
      cacheBar: ["#c96442", "#4c7a6b", "#c6923a", "#a8a29e"],
    },
    dark: {
      page: "#131210",
      card: "#1b1916",
      border: "#2c2823",
      segBg: "#24211d",
      segActive: "#322d27",
      bar: "#342e27",
      barHot: "#e08260",
      line: "#e08260",
      grid: "rgb(255 250 240 / 0.075)",
      ok: "#4ade80",
      heat: ["#24211d", "#4a2c20", "#7c412c", "#b85c3c", "#e69170"],
      cats: ["#e08260", "#6ba692", "#7c99bf", "#dfb05c", "#b396bd", "#575047"],
      cacheBar: ["#e08260", "#6ba692", "#dfb05c", "#78716c"],
    },
  },
];

const THEME_STORAGE_KEY = "helm.usage.theme.v1";
const HEX_RE = /^#[0-9a-f]{6}$/i;

export function defaultUsageTheme(): UsageThemeConfig {
  return { preset: "slate", overrides: { light: {}, dark: {} } };
}

function isPresetId(v: unknown): v is UsagePaletteId {
  return v === "slate" || v === "ink" || v === "emerald" || v === "terracotta";
}

function sanitizeOverrides(raw: unknown): Partial<Record<UsageColorKey, string>> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const out: Partial<Record<UsageColorKey, string>> = {};
  for (const { key } of USAGE_COLOR_FIELDS) {
    const val = obj[key];
    if (typeof val === "string" && HEX_RE.test(val.trim())) {
      out[key] = val.trim().toLowerCase();
    }
  }
  return out;
}

export function loadUsageTheme(): UsageThemeConfig {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY);
    if (!raw) return defaultUsageTheme();
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const preset = isPresetId(parsed.preset) ? parsed.preset : "slate";
    const overridesObj =
      parsed.overrides && typeof parsed.overrides === "object" && !Array.isArray(parsed.overrides)
        ? (parsed.overrides as Record<string, unknown>)
        : {};
    return {
      preset,
      overrides: {
        light: sanitizeOverrides(overridesObj.light),
        dark: sanitizeOverrides(overridesObj.dark),
      },
    };
  } catch {
    return defaultUsageTheme();
  }
}

export function saveUsageTheme(config: UsageThemeConfig) {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, JSON.stringify(config));
  } catch {
    /* ignore quota errors */
  }
}

export function resolveUsagePalette(
  config: UsageThemeConfig,
  mode: UsageColorMode,
): {
  colors: UsagePaletteColors;
  customHot: boolean;
  hasOverrides: boolean;
} {
  const preset = USAGE_PRESETS.find((p) => p.id === config.preset) ?? USAGE_PRESETS[0];
  const base = preset[mode];
  const ov = config.overrides[mode] ?? {};
  const colors: UsagePaletteColors = {
    ...base,
    ...(ov.page ? { page: ov.page } : {}),
    ...(ov.card ? { card: ov.card } : {}),
    ...(ov.bar ? { bar: ov.bar } : {}),
    ...(ov.barHot ? { barHot: ov.barHot } : {}),
    ...(ov.line ? { line: ov.line } : {}),
    ...(ov.ok ? { ok: ov.ok } : {}),
  };
  return {
    colors,
    customHot: Boolean(ov.barHot),
    hasOverrides: Object.keys(ov).length > 0,
  };
}

export function usageThemeVars(
  config: UsageThemeConfig,
  mode: UsageColorMode,
  opts?: { glass?: boolean },
): Record<string, string> {
  const { colors, customHot } = resolveUsagePalette(config, mode);
  const ov = config.overrides[mode] ?? {};
  const glass = Boolean(opts?.glass);
  const t0 = glass
    ? mode === "dark"
      ? "rgb(255 255 255 / 0.065)"
      : "rgb(15 16 18 / 0.055)"
    : colors.heat[0];
  const t1 = customHot ? `color-mix(in srgb, ${colors.barHot} 22%, ${colors.card})` : colors.heat[1];
  const t2 = customHot ? `color-mix(in srgb, ${colors.barHot} 46%, ${colors.card})` : colors.heat[2];
  const t3 = customHot ? `color-mix(in srgb, ${colors.barHot} 74%, ${colors.card})` : colors.heat[3];
  const t4 = customHot ? colors.barHot : colors.heat[4];

  const vars: Record<string, string> = {
    "--u-bar": colors.bar,
    "--u-bar-hot": colors.barHot,
    "--u-line": colors.line,
    "--u-grid": colors.grid,
    "--u-ok": colors.ok,
    "--u-t0": t0,
    "--u-t1": t1,
    "--u-t2": t2,
    "--u-t3": t3,
    "--u-t4": t4,
    "--u-c0": customHot ? colors.barHot : colors.cats[0],
    "--u-c1": colors.cats[1],
    "--u-c2": colors.cats[2],
    "--u-c3": colors.cats[3],
    "--u-c4": colors.cats[4],
    "--u-c5": colors.cats[5],
    "--u-cache-0": customHot ? colors.barHot : colors.cacheBar[0],
    "--u-cache-1": colors.cacheBar[1],
    "--u-cache-2": colors.cacheBar[2],
    "--u-cache-3": colors.cacheBar[3],
    "--u-hour-base": colors.bar,
    "--u-hour-strong": `color-mix(in srgb, ${colors.barHot} 65%, ${colors.bar})`,
    "--u-hour-peak": colors.barHot,
  };
  if (!glass || ov.page) {
    vars["--u-page"] = colors.page;
  }
  if (!glass || ov.card) {
    vars["--u-card"] = colors.card;
    vars["--u-border"] = colors.border;
    vars["--u-seg-bg"] = colors.segBg;
    vars["--u-seg-active"] = colors.segActive;
  }
  return vars;
}
