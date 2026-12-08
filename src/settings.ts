import type { ModelInfo, UiMode } from "./bridge/types";
import type { RateLimitWindow } from "./chat/types";

export type ThemeMode = "system" | "light" | "dark";

export interface Settings {
  defaultMode: UiMode;
  defaultModel: string | null;
  defaultEffort: string | null;
  theme: ThemeMode;
  promptSuggestions: boolean;
}

const SETTINGS_KEY = "claude-helm.settings";
const RECENT_KEY = "claude-helm.recent-projects";
const WORKSPACE_META_KEY = "claude-helm.workspace-meta";
const RATE_LIMITS_KEY = "claude-helm.rate-limits";
const INIT_MODEL_CACHE_KEY = "claude-helm.init-model-cache";
const RECENT_MODEL_PREFS_KEY = "claude-helm.recent-model-prefs";

export type SidebarTab = "active" | "archived" | "projects";
export type SidebarView = "grouped" | "flat";
export type SidebarSort = "recent" | "manual";

export interface WorkspaceMeta {
  pinnedIds: string[];
  archivedIds: string[];
  managedProjects: string[];
  sessionAliases: Record<string, string>;
  collapsedProjects: string[];
  sidebarTab: SidebarTab;
  sidebarView: SidebarView;
  sidebarSort: SidebarSort;
  manualOrder: string[];
  sidebarCollapsed: boolean;
  rightPanelWidth: number;
  reviewCompactJavaPaths: boolean;
}

export const DEFAULT_WORKSPACE_META: WorkspaceMeta = {
  pinnedIds: [],
  archivedIds: [],
  managedProjects: [],
  sessionAliases: {},
  collapsedProjects: [],
  sidebarTab: "active",
  sidebarView: "grouped",
  sidebarSort: "recent",
  manualOrder: [],
  sidebarCollapsed: false,
  rightPanelWidth: 460,
  reviewCompactJavaPaths: true,
};

export const DEFAULT_SETTINGS: Settings = {
  defaultMode: "default",
  defaultModel: null,
  defaultEffort: null,
  theme: "system",
  promptSuggestions: true,
};

export function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    return raw ? { ...DEFAULT_SETTINGS, ...(JSON.parse(raw) as Partial<Settings>) } : DEFAULT_SETTINGS;
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function saveSettings(settings: Settings): void {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}

export function loadRecentProjects(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    return raw ? (JSON.parse(raw) as string[]) : [];
  } catch {
    return [];
  }
}

export function saveRecentProjects(projects: string[]): void {
  localStorage.setItem(RECENT_KEY, JSON.stringify(projects.slice(0, 8)));
}

export function applyTheme(theme: ThemeMode): void {
  const dark = theme === "dark" || (theme === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
}

export function loadWorkspaceMeta(): WorkspaceMeta {
  try {
    const raw = localStorage.getItem(WORKSPACE_META_KEY);
    if (!raw) return DEFAULT_WORKSPACE_META;
    const parsed = JSON.parse(raw) as Partial<WorkspaceMeta>;
    return {
      pinnedIds: Array.isArray(parsed.pinnedIds) ? parsed.pinnedIds : [],
      archivedIds: Array.isArray(parsed.archivedIds) ? parsed.archivedIds : [],
      managedProjects: Array.isArray(parsed.managedProjects) ? parsed.managedProjects : [],
      sessionAliases: parsed.sessionAliases && typeof parsed.sessionAliases === "object" ? parsed.sessionAliases : {},
      collapsedProjects: Array.isArray(parsed.collapsedProjects) ? parsed.collapsedProjects : [],
      sidebarTab: parsed.sidebarTab === "archived" || parsed.sidebarTab === "projects" ? parsed.sidebarTab : "active",
      sidebarView: parsed.sidebarView === "flat" ? "flat" : "grouped",
      sidebarSort: parsed.sidebarSort === "manual" ? "manual" : "recent",
      manualOrder: Array.isArray(parsed.manualOrder) ? parsed.manualOrder : [],
      sidebarCollapsed: Boolean(parsed.sidebarCollapsed),
      rightPanelWidth:
        typeof parsed.rightPanelWidth === "number" && Number.isFinite(parsed.rightPanelWidth)
          ? Math.max(320, parsed.rightPanelWidth)
          : DEFAULT_WORKSPACE_META.rightPanelWidth,
      reviewCompactJavaPaths:
        typeof parsed.reviewCompactJavaPaths === "boolean"
          ? parsed.reviewCompactJavaPaths
          : DEFAULT_WORKSPACE_META.reviewCompactJavaPaths,
    };
  } catch {
    return DEFAULT_WORKSPACE_META;
  }
}

export function saveWorkspaceMeta(meta: WorkspaceMeta): void {
  try {
    localStorage.setItem(WORKSPACE_META_KEY, JSON.stringify(meta));
  } catch {
    // ignore storage quota errors
  }
}

export function loadRateLimits(): Record<string, RateLimitWindow> {
  try {
    const raw = localStorage.getItem(RATE_LIMITS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, RateLimitWindow> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (!value || typeof value !== "object") continue;
      const w = value as Partial<RateLimitWindow>;
      if (typeof w.key === "string" && typeof w.label === "string" && typeof w.usedPercent === "number") {
        out[key] = {
          key: w.key,
          label: w.label,
          group: typeof w.group === "string" ? w.group : "Claude 订阅额度",
          usedPercent: Math.max(0, Math.min(100, w.usedPercent)),
          ...(typeof w.resetsAtMs === "number" ? { resetsAtMs: w.resetsAtMs } : {}),
          ...(typeof w.status === "string" ? { status: w.status } : {}),
          updatedAtMs: typeof w.updatedAtMs === "number" ? w.updatedAtMs : Date.now(),
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function saveRateLimits(limits: Record<string, RateLimitWindow>): void {
  try {
    localStorage.setItem(RATE_LIMITS_KEY, JSON.stringify(limits));
  } catch {
    // ignore storage quota errors
  }
}

export interface CachedModelInit {
  fingerprint: string;
  models: ModelInfo[];
  updatedAtMs: number;
}

export interface RecentModelPref {
  model: string | null;
  effort: string | null;
  updatedAtMs: number;
}

export function loadInitModelCache(): Record<string, CachedModelInit> {
  try {
    const raw = localStorage.getItem(INIT_MODEL_CACHE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, CachedModelInit> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (!value || typeof value !== "object") continue;
      const entry = value as Partial<CachedModelInit>;
      if (typeof entry.fingerprint !== "string" || !Array.isArray(entry.models)) continue;
      const models = entry.models.filter(
        (m): m is ModelInfo =>
          Boolean(m) &&
          typeof m === "object" &&
          typeof (m as ModelInfo).value === "string" &&
          typeof (m as ModelInfo).displayName === "string",
      );
      if (models.length === 0) continue;
      out[key] = {
        fingerprint: entry.fingerprint,
        models,
        updatedAtMs: typeof entry.updatedAtMs === "number" ? entry.updatedAtMs : Date.now(),
      };
    }
    return out;
  } catch {
    return {};
  }
}

export function saveInitModelCache(cache: Record<string, CachedModelInit>): void {
  try {
    localStorage.setItem(INIT_MODEL_CACHE_KEY, JSON.stringify(cache));
  } catch {
    // ignore storage quota errors
  }
}

export function loadRecentModelPrefs(): Record<string, RecentModelPref> {
  try {
    const raw = localStorage.getItem(RECENT_MODEL_PREFS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, RecentModelPref> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (!value || typeof value !== "object") continue;
      const entry = value as Partial<RecentModelPref>;
      out[key] = {
        model: typeof entry.model === "string" ? entry.model : null,
        effort: typeof entry.effort === "string" ? entry.effort : null,
        updatedAtMs: typeof entry.updatedAtMs === "number" ? entry.updatedAtMs : Date.now(),
      };
    }
    return out;
  } catch {
    return {};
  }
}

export function saveRecentModelPrefs(prefs: Record<string, RecentModelPref>): void {
  try {
    localStorage.setItem(RECENT_MODEL_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage quota errors
  }
}
