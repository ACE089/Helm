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

export interface WorktreeSpace {
  path: string;
  parentCwd: string;
  name: string;
  branch: string;
  repos: { relPath: string; baseRef: string }[];
  createdAtMs: number;
}

export interface WorktreeDefaults {
  baseRef: string;
  repos: string[];
}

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
  reviewListWidth: number;
  reviewDiffMode: "unified" | "split";
  reviewDiffWrap: boolean;
  worktreeSpaces: WorktreeSpace[];
  worktreeDefaults: Record<string, WorktreeDefaults>;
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
  reviewListWidth: 300,
  reviewDiffMode: "unified",
  reviewDiffWrap: true,
  worktreeSpaces: [],
  worktreeDefaults: {},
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

function sanitizeWorktreeSpaces(raw: unknown): WorktreeSpace[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: WorktreeSpace[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const s = item as Partial<WorktreeSpace>;
    if (
      typeof s.path !== "string" ||
      typeof s.parentCwd !== "string" ||
      typeof s.name !== "string" ||
      typeof s.branch !== "string" ||
      !Array.isArray(s.repos) ||
      seen.has(s.path)
    ) {
      continue;
    }
    const repos = s.repos
      .filter(
        (r): r is { relPath: string; baseRef: string } =>
          Boolean(r) &&
          typeof r === "object" &&
          typeof (r as { relPath?: unknown }).relPath === "string" &&
          typeof (r as { baseRef?: unknown }).baseRef === "string",
      )
      .map((r) => ({ relPath: r.relPath, baseRef: r.baseRef }));
    seen.add(s.path);
    out.push({
      path: s.path,
      parentCwd: s.parentCwd,
      name: s.name,
      branch: s.branch,
      repos,
      createdAtMs: typeof s.createdAtMs === "number" ? s.createdAtMs : 0,
    });
  }
  return out;
}

function sanitizeWorktreeDefaults(raw: unknown): Record<string, WorktreeDefaults> {
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, WorktreeDefaults> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const d = value as Partial<WorktreeDefaults>;
    out[key] = {
      baseRef: typeof d.baseRef === "string" ? d.baseRef : "",
      repos: Array.isArray(d.repos) ? d.repos.filter((r): r is string => typeof r === "string") : [],
    };
  }
  return out;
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
      reviewListWidth:
        typeof parsed.reviewListWidth === "number" && Number.isFinite(parsed.reviewListWidth)
          ? Math.max(220, Math.min(640, parsed.reviewListWidth))
          : DEFAULT_WORKSPACE_META.reviewListWidth,
      reviewDiffMode: parsed.reviewDiffMode === "split" ? "split" : "unified",
      reviewDiffWrap:
        typeof parsed.reviewDiffWrap === "boolean"
          ? parsed.reviewDiffWrap
          : DEFAULT_WORKSPACE_META.reviewDiffWrap,
      worktreeSpaces: sanitizeWorktreeSpaces(parsed.worktreeSpaces),
      worktreeDefaults: sanitizeWorktreeDefaults(parsed.worktreeDefaults),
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
