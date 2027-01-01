import { DEFAULT_TYPOGRAPHY, readTypography, type Typography } from "./typography";
import type { AcpConfigOption, HarnessModelCapability, ModelInfo, UiMode } from "./bridge/types";
import { normalizeQuotaWindowLabel } from "./chat/acp-usage";
import type { HarnessQuota } from "./chat/types";
import { isHarnessId, type BuiltinHarnessId, type HarnessId } from "./harness";
import { msg } from "./locale";
import { readShortcuts, type ShortcutOverrides } from "./ui/shortcuts";
import { defaultTranslation, readTranslation, type TranslationSettings } from "./translation/config";

export const THEMES = [
  { value: "system", get label() { return msg("跟随系统"); } },
  { value: "light", get label() { return msg("浅色"); } },
  { value: "dark", get label() { return msg("深色"); } },
] as const;
export type ThemeMode = (typeof THEMES)[number]["value"];
export const COMPOSER_WEATHER = [
  { value: "off", get label() { return msg("关闭"); } },
  { value: "snow", get label() { return msg("下雪"); } },
  { value: "rain", get label() { return msg("下雨"); } },
  { value: "sunny", get label() { return msg("阳光"); } },
  { value: "cloudy", get label() { return msg("阴天"); } },
] as const;
export type ComposerWeatherMode = (typeof COMPOSER_WEATHER)[number]["value"];
export type ReviewViewMode = "repo" | "files";
export type ProcessOpenPosition = "start" | "end";

export type CommitHarness = "auto" | "claude" | "codex" | "antigravity";
export type CommitLanguage = "auto" | "zh" | "en" | "custom";

export interface Settings extends Typography {
  taskDensity: "compact" | "standard" | "detailed";
  maxLiveProcesses: number;
  taskPending: boolean;
  taskErrors: boolean;
  taskDone: boolean;
  taskBackground: boolean;
  taskBadge: boolean;
  commitHarness: CommitHarness;
  commitModel: string;
  commitEffort: string;
  commitLanguage: CommitLanguage;
  commitCustomLanguage: string;
  commitInstructions: string;
  defaultHarness: "recent" | HarnessId;
  defaultMode: UiMode;
  defaultModel: string | null;
  defaultEffort: string | null;
  theme: ThemeMode;
  liquidGlass: boolean;
  autoArchiveEnabled: boolean;
  autoArchiveDays: number;
  composerWeather: ComposerWeatherMode;
  composerMascot: boolean;
  translation: TranslationSettings;
  promptSuggestions: boolean;
  reviewViewMode: ReviewViewMode;
  diffWordHighlight: boolean;
  processOpenPosition: ProcessOpenPosition;
  preventSleepWhileRunning: boolean;
  preventSleepForSchedules: boolean;
  shortcuts: ShortcutOverrides;
}

const SETTINGS_KEY = "claude-helm.settings";
const RECENT_KEY = "claude-helm.recent-projects";
const WORKSPACE_META_KEY = "claude-helm.workspace-meta";
const HARNESS_USAGE_KEY = "claude-helm.harness-usage";
const INIT_MODEL_CACHE_KEY = "claude-helm.init-model-cache";
const RECENT_MODEL_PREFS_KEY = "claude-helm.recent-model-prefs";
const RECENT_HARNESS_KEY = "claude-helm.recent-harness";
const HARNESS_CATALOG_KEY = "claude-helm.harness-catalog";
const ACP_DEFAULTS_KEY = "claude-helm.acp-defaults";
const ACP_MODEL_THOUGHTS_KEY = "claude-helm.acp-model-thoughts";
export const DISMISSED_UPDATES_KEY = "claude-helm.dismissed-updates";

export function hasExistingHelmPreferences(): boolean {
  try {
    return Object.keys(localStorage).some((key) => key.startsWith("claude-helm.") || key.startsWith("helm."));
  } catch {
    // Inaccessible storage cannot safely distinguish an upgrade from a clean install.
    return true;
  }
}

export interface HarnessCatalogEntry {
  configOptions: AcpConfigOption[];
  modelCapabilities?: HarnessModelCapability[];
  thoughtLevelsByModel?: Record<string, string[]>;
  agentVersion?: string;
  defaultMode?: string;
  defaultModel?: string;
  updatedAtMs: number;
}

type WorkspaceCatalogHarness = "pi" | "opencode";

export type HarnessCatalog = Partial<Record<HarnessId, HarnessCatalogEntry>> & {
  workspaces?: Partial<Record<WorkspaceCatalogHarness, Record<string, HarnessCatalogEntry>>>;
};

export function isWorkspaceCatalogHarness(harness: HarnessId): harness is WorkspaceCatalogHarness {
  return harness === "pi" || harness === "opencode";
}

export function harnessCatalogCwd(cwd?: string): string {
  return cwd?.replace(/\/+$/, "") || (cwd ? "/" : "");
}

export function getHarnessCatalogEntry(catalog: HarnessCatalog, harness: HarnessId, cwd?: string): HarnessCatalogEntry | undefined {
  return isWorkspaceCatalogHarness(harness)
    ? catalog.workspaces?.[harness]?.[harnessCatalogCwd(cwd)]
    : catalog[harness];
}

export function withHarnessCatalogEntry(catalog: HarnessCatalog, harness: HarnessId, cwd: string | undefined, entry: HarnessCatalogEntry): HarnessCatalog {
  if (!isWorkspaceCatalogHarness(harness)) return { ...catalog, [harness]: entry };
  return { ...catalog, workspaces: {
    ...catalog.workspaces,
    [harness]: { ...catalog.workspaces?.[harness], [harnessCatalogCwd(cwd)]: entry },
  } };
}
export type AcpDefaults = Partial<Record<HarnessId, Record<string, string>>>;
export type AcpModelThoughts = Partial<Record<HarnessId, Record<string, string>>>;
export type DismissedUpdates = Partial<Record<HarnessId, string>>;

function sanitizeDismissedUpdates(raw: unknown): DismissedUpdates {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: DismissedUpdates = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!isHarnessId(key) || typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    result[key] = trimmed;
  }
  return result;
}

export function loadDismissedUpdates(): DismissedUpdates {
  try {
    const raw = localStorage.getItem(DISMISSED_UPDATES_KEY);
    if (!raw) return {};
    return sanitizeDismissedUpdates(JSON.parse(raw));
  } catch {
    return {};
  }
}

export function saveDismissedUpdates(updates: DismissedUpdates): void {
  try {
    localStorage.setItem(DISMISSED_UPDATES_KEY, JSON.stringify(sanitizeDismissedUpdates(updates)));
  } catch {
    // ignore storage quota / inaccessible storage errors
  }
}

export function savedRecentHarness(): HarnessId | null {
  try {
    const id = localStorage.getItem(RECENT_HARNESS_KEY);
    return isHarnessId(id) ? id : null;
  } catch { return "claude"; }
}

export function loadRecentHarness(): HarnessId {
  return savedRecentHarness() ?? "claude";
}

export function saveRecentHarness(harness: HarnessId): void {
  try { localStorage.setItem(RECENT_HARNESS_KEY, harness); } catch { return; }
}

function sanitizeHarnessCatalogEntry(raw: unknown): HarnessCatalogEntry | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const entry = raw as Record<string, unknown>;
  if (!Array.isArray(entry.configOptions) || typeof entry.updatedAtMs !== "number" || !Number.isFinite(entry.updatedAtMs)) return;
  const options: AcpConfigOption[] = entry.configOptions.flatMap((value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return [];
    const option = value as Record<string, unknown>;
    if (typeof option.id !== "string" || typeof option.name !== "string" ||
      typeof option.currentValue !== "string" || !Array.isArray(option.options)) return [];
    const choices = option.options.flatMap((value: unknown) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return [];
      const choice = value as Record<string, unknown>;
      if (typeof choice.value !== "string" || typeof choice.name !== "string") return [];
      return [{ value: choice.value, name: choice.name,
        ...(typeof choice.description === "string" || choice.description === null ? { description: choice.description } : {}) }];
    });
    return [{ id: option.id, name: option.name, currentValue: option.currentValue, options: choices,
      ...(typeof option.type === "string" ? { type: option.type } : {}),
      ...(typeof option.category === "string" || option.category === null ? { category: option.category } : {}) }];
  });
  const modelCapabilities: HarnessModelCapability[] | undefined = Array.isArray(entry.modelCapabilities)
    ? entry.modelCapabilities.flatMap((item: unknown) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return [];
        const cap = item as Record<string, unknown>;
        if (typeof cap.id !== "string" || typeof cap.name !== "string" || !Array.isArray(cap.thoughtLevels)) return [];
        const levels = cap.thoughtLevels.filter((v): v is string => typeof v === "string");
        return [{
          id: cap.id,
          name: cap.name,
          thoughtLevels: levels,
          ...(typeof cap.defaultEffort === "string" ? { defaultEffort: cap.defaultEffort } : {}),
          ...(cap.supportsFast === true ? { supportsFast: true } : {}),
        }];
      })
    : undefined;
  const thoughtLevelsByModel: Record<string, string[]> | undefined =
    entry.thoughtLevelsByModel && typeof entry.thoughtLevelsByModel === "object" && !Array.isArray(entry.thoughtLevelsByModel)
      ? Object.fromEntries(
          Object.entries(entry.thoughtLevelsByModel as Record<string, unknown>).flatMap(([k, v]) =>
            Array.isArray(v) ? [[k, v.filter((lvl): lvl is string => typeof lvl === "string")]] : [],
          ),
        )
      : undefined;
  return {
    configOptions: options,
    updatedAtMs: entry.updatedAtMs,
    ...(typeof entry.agentVersion === "string" ? { agentVersion: entry.agentVersion } : {}),
    ...(typeof entry.defaultMode === "string" ? { defaultMode: entry.defaultMode } : {}),
    ...(typeof entry.defaultModel === "string" ? { defaultModel: entry.defaultModel } : {}),
    ...(modelCapabilities ? { modelCapabilities } : {}),
    ...(thoughtLevelsByModel ? { thoughtLevelsByModel } : {}),
  };
}

export function loadHarnessCatalog(): HarnessCatalog {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(HARNESS_CATALOG_KEY) ?? "{}");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const stored = raw as Record<string, unknown>;
    let result: HarnessCatalog = {};
    for (const id of Object.keys(stored).filter(isHarnessId)) {
      // Older project-sensitive caches had no cwd, so they cannot be reused safely.
      if (isWorkspaceCatalogHarness(id)) continue;
      const entry = sanitizeHarnessCatalogEntry(stored[id]);
      if (entry) result[id] = entry;
    }
    if (stored.workspaces && typeof stored.workspaces === "object") {
      const workspaces = stored.workspaces as Record<string, unknown>;
      for (const id of Object.keys(workspaces).filter(isHarnessId).filter(isWorkspaceCatalogHarness)) {
        const entries = workspaces[id];
        if (!entries || typeof entries !== "object" || Array.isArray(entries)) continue;
        for (const [cwd, rawEntry] of Object.entries(entries)) {
          if (cwd !== "" && !cwd.startsWith("/")) continue;
          const entry = sanitizeHarnessCatalogEntry(rawEntry);
          if (entry) result = withHarnessCatalogEntry(result, id, cwd, entry);
        }
      }
    }
    return result;
  } catch { return {}; }
}

export function saveHarnessCatalog(catalog: HarnessCatalog): void {
  try { localStorage.setItem(HARNESS_CATALOG_KEY, JSON.stringify(catalog)); } catch { return; }
}

export function loadAcpDefaults(): AcpDefaults {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(ACP_DEFAULTS_KEY) ?? "{}");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const result: AcpDefaults = {};
    for (const id of Object.keys(raw).filter(isHarnessId)) {
      const entry = (raw as Record<string, unknown>)[id];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      result[id] = Object.fromEntries(Object.entries(entry).filter(([key, value]) =>
        typeof value === "string" && !(id === "kimi" && key === "mode"),
      ));
    }
    return result;
  } catch { return {}; }
}

export function saveAcpDefaults(defaults: AcpDefaults): void {
  try { localStorage.setItem(ACP_DEFAULTS_KEY, JSON.stringify(defaults)); } catch { return; }
}

export function loadAcpModelThoughts(): AcpModelThoughts {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(ACP_MODEL_THOUGHTS_KEY) ?? "{}");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const result: AcpModelThoughts = {};
    for (const id of Object.keys(raw).filter(isHarnessId)) {
      const entry = (raw as Record<string, unknown>)[id];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      result[id] = Object.fromEntries(Object.entries(entry).filter(([, value]) => typeof value === "string"));
    }
    return result;
  } catch { return {}; }
}

export function saveAcpModelThoughts(thoughts: AcpModelThoughts): void {
  try { localStorage.setItem(ACP_MODEL_THOUGHTS_KEY, JSON.stringify(thoughts)); } catch { return; }
}

export type SidebarTab = "active" | "archived" | "projects";
export type SettingsSection = "general" | "experiments" | "appearance" | "tasks" | "skills" | "harness-plugins" | BuiltinHarnessId;
export type SidebarView = "grouped" | "flat" | "cards";
export type SidebarNavStyle = "inline" | "rail";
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
  unarchivedAt?: Record<string, number>;
  managedProjects: string[];
  sessionAliases: Record<string, string>;
  routerTitleAt?: Record<string, number>;
  collapsedProjects: string[];
  sidebarTab: SidebarTab;
  sidebarView: SidebarView;
  sidebarNavStyle: SidebarNavStyle;
  sidebarSort: SidebarSort;
  manualOrder: string[];
  manualProjectOrder: string[];
  archivedCardIndex: number;
  sidebarCollapsed: boolean;
  sidebarWidth: number;
  sidebarHarnessFilter: "all" | HarnessId;
  hiddenAcpSessions: string[];
  acpSideSessionIds: string[];
  rightPanelWidth: number;
  reviewListWidth: number;
  reviewDiffMode: "unified" | "split";
  reviewDiffWrap: boolean;
  reviewDiffSplitRatio: number;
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
  sidebarNavStyle: "inline",
  sidebarSort: "manual",
  manualOrder: [],
  manualProjectOrder: [],
  archivedCardIndex: 0,
  sidebarCollapsed: false,
  sidebarWidth: 268,
  sidebarHarnessFilter: "all",
  hiddenAcpSessions: [],
  acpSideSessionIds: [],
  rightPanelWidth: 460,
  reviewListWidth: 300,
  reviewDiffMode: "unified",
  reviewDiffWrap: true,
  reviewDiffSplitRatio: 0.5,
  worktreeSpaces: [],
  worktreeDefaults: {},
};

export const DEFAULT_SETTINGS: Settings = {
  ...DEFAULT_TYPOGRAPHY,
  taskDensity:"standard",
  maxLiveProcesses: 4,
  taskPending:true,
  taskErrors:true,
  taskDone:true,
  taskBackground:true,
  taskBadge:true,
  commitHarness: "auto",
  commitModel: "",
  commitEffort: "",
  commitLanguage: "auto",
  commitCustomLanguage: "",
  commitInstructions: "",
  defaultHarness: "recent",
  defaultMode: "default",
  defaultModel: null,
  defaultEffort: null,
  theme: "system",
  liquidGlass: false,
  autoArchiveEnabled: false,
  autoArchiveDays: 7,
  composerWeather: "snow",
  composerMascot: true,
  translation: defaultTranslation,
  promptSuggestions: true,
  reviewViewMode: "repo",
  diffWordHighlight: true,
  processOpenPosition: "start",
  preventSleepWhileRunning: false,
  preventSleepForSchedules: false,
  shortcuts: {},
};

function positiveInteger(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

export function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    // A previous display preference can supply the interval, but never opt in to archiving.
    const { sessionFold, ...parsed } = JSON.parse(raw) as Partial<Omit<Settings, "theme">> & {
      theme?: unknown;
      sessionFold?: { days?: unknown };
    };
    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
      ...readTypography(parsed),
      theme: THEMES.find(({ value }) => value === parsed.theme)?.value ?? DEFAULT_SETTINGS.theme,
      liquidGlass: parsed.liquidGlass === true || parsed.theme === "glass",
      autoArchiveEnabled: parsed.autoArchiveEnabled === true,
      autoArchiveDays: positiveInteger(parsed.autoArchiveDays ?? sessionFold?.days, DEFAULT_SETTINGS.autoArchiveDays),
      translation: readTranslation(parsed.translation),
      maxLiveProcesses: positiveInteger(parsed.maxLiveProcesses, DEFAULT_SETTINGS.maxLiveProcesses),
      composerWeather: COMPOSER_WEATHER.find(({ value }) => value === parsed.composerWeather)?.value
        ?? DEFAULT_SETTINGS.composerWeather,
      composerMascot: parsed.composerMascot !== false,
      commitHarness: parsed.commitHarness === "claude" || parsed.commitHarness === "codex" || parsed.commitHarness === "antigravity"
        ? parsed.commitHarness : "auto",
      commitModel: typeof parsed.commitModel === "string" ? parsed.commitModel.trim() : "",
      commitEffort: typeof parsed.commitEffort === "string" ? parsed.commitEffort.trim() : "",
      commitLanguage: ["en", "zh", "custom"].includes(parsed.commitLanguage ?? "") ? parsed.commitLanguage! : "auto",
      commitCustomLanguage: typeof parsed.commitCustomLanguage === "string" ? parsed.commitCustomLanguage : "",
      commitInstructions: typeof parsed.commitInstructions === "string" ? parsed.commitInstructions : "",
      defaultHarness: isHarnessId(parsed.defaultHarness) ? parsed.defaultHarness : "recent",
      reviewViewMode: parsed.reviewViewMode === "files" ? "files" : "repo",
      diffWordHighlight: parsed.diffWordHighlight !== false,
      processOpenPosition: parsed.processOpenPosition === "end" ? "end" : "start",
      preventSleepWhileRunning: parsed.preventSleepWhileRunning === true,
      preventSleepForSchedules: parsed.preventSleepForSchedules === true,
      shortcuts: readShortcuts(parsed.shortcuts),
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function saveSettings(settings: Settings): void {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { return; }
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
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(projects.slice(0, 8))); } catch { return; }
}

export function applyTheme(theme: ThemeMode, liquidGlass: boolean): () => void {
  const root = document.documentElement;
  const system = theme === "system"
    ? window.matchMedia("(prefers-color-scheme: dark)") : null;
  // Canvas renderers, syntax colours and the terminal still need a concrete palette.
  const sync = () => {
    root.dataset.theme = theme === "dark" || system?.matches ? "dark" : "light";
  };
  if (liquidGlass) root.dataset.material = "glass";
  else delete root.dataset.material;
  sync();
  system?.addEventListener("change", sync);
  return () => system?.removeEventListener("change", sync);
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
      unarchivedAt: parsed.unarchivedAt && typeof parsed.unarchivedAt === "object"
        ? Object.fromEntries(Object.entries(parsed.unarchivedAt).filter(([, at]) => Number.isFinite(at) && at > 0))
        : undefined,
      managedProjects: Array.isArray(parsed.managedProjects) ? parsed.managedProjects : [],
      sessionAliases: parsed.sessionAliases && typeof parsed.sessionAliases === "object" ? parsed.sessionAliases : {},
      routerTitleAt: parsed.routerTitleAt && typeof parsed.routerTitleAt === "object" ? parsed.routerTitleAt : undefined,
      collapsedProjects: Array.isArray(parsed.collapsedProjects) ? parsed.collapsedProjects : [],
      sidebarTab: parsed.sidebarTab === "archived" || parsed.sidebarTab === "projects" ? parsed.sidebarTab : "active",
      sidebarView: parsed.sidebarView === "flat" || parsed.sidebarView === "cards" ? parsed.sidebarView : "grouped",
      sidebarNavStyle: parsed.sidebarNavStyle === "rail" ? "rail" : "inline",
      sidebarSort: parsed.sidebarSort === "recent" ? "recent" : "manual",
      manualOrder: Array.isArray(parsed.manualOrder)
        ? parsed.manualOrder.filter((id): id is string => typeof id === "string" && id.length > 0)
        : [],
      manualProjectOrder: Array.isArray(parsed.manualProjectOrder)
        ? parsed.manualProjectOrder.filter((cwd): cwd is string => typeof cwd === "string" && cwd.length > 0)
        : [],
      archivedCardIndex:
        typeof parsed.archivedCardIndex === "number" &&
        Number.isInteger(parsed.archivedCardIndex) &&
        parsed.archivedCardIndex >= 0
          ? parsed.archivedCardIndex
          : 0,
      sidebarCollapsed: Boolean(parsed.sidebarCollapsed),
      sidebarWidth:
        typeof parsed.sidebarWidth === "number" && Number.isFinite(parsed.sidebarWidth)
          ? Math.max(220, Math.min(480, parsed.sidebarWidth))
          : DEFAULT_WORKSPACE_META.sidebarWidth,
      sidebarHarnessFilter: isHarnessId(parsed.sidebarHarnessFilter)
        ? parsed.sidebarHarnessFilter : "all",
      hiddenAcpSessions: Array.isArray(parsed.hiddenAcpSessions) ? parsed.hiddenAcpSessions.filter((id): id is string => typeof id === "string") : [],
      acpSideSessionIds: Array.isArray(parsed.acpSideSessionIds)
        ? parsed.acpSideSessionIds.filter((id): id is string => typeof id === "string" && id.length > 0)
        : [],
      rightPanelWidth:
        typeof parsed.rightPanelWidth === "number" && Number.isFinite(parsed.rightPanelWidth)
          ? Math.max(320, parsed.rightPanelWidth)
          : DEFAULT_WORKSPACE_META.rightPanelWidth,
      reviewListWidth:
        typeof parsed.reviewListWidth === "number" && Number.isFinite(parsed.reviewListWidth)
          ? Math.max(220, Math.min(4000, parsed.reviewListWidth))
          : DEFAULT_WORKSPACE_META.reviewListWidth,
      reviewDiffMode: parsed.reviewDiffMode === "split" ? "split" : "unified",
      reviewDiffWrap:
        typeof parsed.reviewDiffWrap === "boolean"
          ? parsed.reviewDiffWrap
          : DEFAULT_WORKSPACE_META.reviewDiffWrap,
      reviewDiffSplitRatio:
        typeof parsed.reviewDiffSplitRatio === "number" && Number.isFinite(parsed.reviewDiffSplitRatio)
          ? Math.max(0.12, Math.min(0.88, parsed.reviewDiffSplitRatio))
          : DEFAULT_WORKSPACE_META.reviewDiffSplitRatio,
      worktreeSpaces: sanitizeWorktreeSpaces(parsed.worktreeSpaces),
      worktreeDefaults: sanitizeWorktreeDefaults(parsed.worktreeDefaults),
    };
  } catch {
    return DEFAULT_WORKSPACE_META;
  }
}

export function saveWorkspaceMeta(meta: WorkspaceMeta): boolean {
  try {
    localStorage.setItem(WORKSPACE_META_KEY, JSON.stringify(meta));
    return true;
  } catch {
    return false;
  }
}

export function loadHarnessUsage(): Partial<Record<HarnessId, HarnessQuota>> {
  try {
    const parsed = JSON.parse(localStorage.getItem(HARNESS_USAGE_KEY) ?? "{}") as Record<string, unknown>;
    const out: Partial<Record<HarnessId, HarnessQuota>> = {};
    for (const [harness, value] of Object.entries(parsed ?? {})) {
      const saved = value as Partial<HarnessQuota> | null;
      if (!isHarnessId(harness) || !Array.isArray(saved?.windows) || typeof saved.fetchedAtMs !== "number") continue;
      const windows = saved.windows
        .filter((w) => w && typeof w.key === "string" && typeof w.label === "string" &&
          typeof w.group === "string" && Number.isFinite(w.usedPercent))
        .map((w) => {
          const label = normalizeQuotaWindowLabel(w.label);
          return label === w.label ? w : { ...w, label };
        });
      const infoGroups = Array.isArray(saved.infoGroups)
        ? saved.infoGroups
            .filter((g) => g && typeof g.name === "string" && g.name.trim() && typeof g.description === "string")
            .map((g) => ({ name: g.name.trim(), description: g.description.trim() }))
        : [];
      if (windows.length || infoGroups.length) {
        out[harness] = {
          windows,
          ...(infoGroups.length ? { infoGroups } : {}),
          fetchedAtMs: saved.fetchedAtMs,
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function saveHarnessUsage(usage: Partial<Record<HarnessId, HarnessQuota>>): void {
  try {
    localStorage.setItem(HARNESS_USAGE_KEY, JSON.stringify(Object.fromEntries(
      Object.entries(usage).flatMap(([harness, quota]) =>
        quota && (quota.windows.length || quota.infoGroups?.length)
          ? [[harness, {
              windows: quota.windows,
              ...(quota.infoGroups?.length ? { infoGroups: quota.infoGroups } : {}),
              fetchedAtMs: quota.fetchedAtMs,
            }]]
          : []),
    )));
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
  fastMode?: boolean;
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
        ...(typeof entry.fastMode === "boolean" ? { fastMode: entry.fastMode } : {}),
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
