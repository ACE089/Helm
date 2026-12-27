import { create } from "zustand";
import {
  bridge,
  type Automation,
  type AutomationProjectTarget,
  type AutomationRun,
  type AutomationSaveInput,
  type SkillInstallation,
  type SkillTargetHost,
} from "./bridge";
import { useApp } from "./app-store";

const ORDER_STORAGE_KEY = "helm.automations.order";
const PARAMS_STORAGE_KEY = "helm.automations.params";
const SKILL_BANNER_DISMISSED_KEY = "helm.automations.skill-banner-dismissed";

export const AUTOMATION_SKILL_HOSTS: readonly { id: SkillTargetHost; label: string }[] = [
  { id: "claude", label: "Claude Code" },
  { id: "codex", label: "Codex" },
  { id: "antigravity", label: "Antigravity" },
  { id: "kimi", label: "Kimi Code" },
  { id: "pi", label: "Pi" },
  { id: "opencode", label: "OpenCode" },
];

type GroupOrderMap = Record<string, string[]>;
type StoredParamValues = Record<string, Record<string, string>>;

function readJsonStorage<T>(key: string, fallback: T): T {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as T;
    }
  } catch {
    // Storage may be inaccessible in restricted environments.
  }
  return fallback;
}

function writeJsonStorage(key: string, value: unknown): void {
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage write errors.
  }
}

function readBannerDismissed(): boolean {
  try {
    return globalThis.localStorage?.getItem(SKILL_BANNER_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

export function collectKnownProjectPaths(): string[] {
  const state = useApp.getState();
  const seen = new Set<string>();
  const add = (p: string | undefined | null) => {
    const trimmed = p?.trim().replace(/\/+$/, "") || (p?.trim() === "/" ? "/" : "");
    if (trimmed) seen.add(trimmed);
  };
  if (state.activeTabId) add(state.tabs[state.activeTabId]?.cwd);
  add(state.welcomeTab?.cwd);
  for (const p of state.workspace.managedProjects) add(p);
  for (const p of state.recentProjects) add(p);
  for (const tab of Object.values(state.tabs)) add(tab.cwd);
  for (const session of state.sessions) add(session.cwd);
  for (const space of state.workspace.worktreeSpaces) {
    add(space.path);
    add(space.parentCwd);
  }
  return [...seen];
}

export function activeWorkspaceCwd(): string | undefined {
  const state = useApp.getState();
  const activeCwd = state.activeTabId ? state.tabs[state.activeTabId]?.cwd : undefined;
  return (
    activeCwd ||
    state.welcomeTab?.cwd ||
    state.workspace.managedProjects.find(Boolean) ||
    state.recentProjects.find(Boolean) ||
    Object.values(state.tabs).find((t) => t.cwd)?.cwd ||
    state.sessions.find((s) => s.cwd)?.cwd
  );
}

export function groupKeyForAutomation(item: Pick<Automation, "location" | "projectPath">): string {
  return item.location === "global" || !item.projectPath ? "global" : `project:${item.projectPath}`;
}

export function sortGroupItems(items: Automation[], orderedIds: readonly string[] | undefined): Automation[] {
  if (!orderedIds || orderedIds.length === 0) return items;
  const rank = new Map<string, number>();
  orderedIds.forEach((id, idx) => rank.set(id, idx));
  return [...items].sort((a, b) => {
    const ra = rank.get(a.id);
    const rb = rank.get(b.id);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return a.name.localeCompare(b.name);
  });
}

export function defaultParamValues(item: Automation, remembered?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const param of item.params) {
    if (remembered && Object.hasOwn(remembered, param.key)) {
      out[param.key] = remembered[param.key];
      continue;
    }
    if (param.type === "boolean") {
      out[param.key] = param.default === true ? "1" : "";
    } else if (typeof param.default === "string") {
      out[param.key] = param.default;
    } else if (param.type === "select" && !param.required && param.options?.length) {
      out[param.key] = param.options[0];
    } else {
      out[param.key] = "";
    }
  }
  return out;
}

export interface AutomationsState {
  items: Automation[];
  loaded: boolean;
  loading: boolean;
  selectedId: string | null;
  highlightedIds: Record<string, number>;
  runsByAutomation: Record<string, AutomationRun[]>;
  liveRuns: Record<string, AutomationRun>;
  groupOrder: GroupOrderMap;
  savedParams: StoredParamValues;
  skillStatuses: Partial<Record<SkillTargetHost, SkillInstallation>>;
  skillBannerDismissed: boolean;
  projectTargetsByCwd: Record<string, AutomationProjectTarget[]>;

  refresh: (opts?: { highlightNew?: boolean }) => Promise<Automation[]>;
  refreshSkills: () => Promise<void>;
  loadProjectTargets: (cwd: string) => Promise<AutomationProjectTarget[]>;
  select: (id: string | null) => void;
  loadRuns: (automationId: string) => Promise<AutomationRun[]>;
  setParamValue: (automationId: string, key: string, value: string) => void;
  setGroupOrder: (groupKey: string, orderedIds: string[]) => void;
  dismissSkillBanner: () => void;
  save: (input: AutomationSaveInput) => Promise<Automation>;
  remove: (id: string) => Promise<void>;
  trust: (id: string) => Promise<Automation>;
  run: (id: string, params?: Record<string, string>) => Promise<AutomationRun>;
  stop: (runId: string) => Promise<void>;
}

let listenersInstalled = false;

export const useAutomations = create<AutomationsState>((set, get) => ({
  items: [],
  loaded: false,
  loading: false,
  selectedId: null,
  highlightedIds: {},
  runsByAutomation: {},
  liveRuns: {},
  groupOrder: readJsonStorage<GroupOrderMap>(ORDER_STORAGE_KEY, {}),
  savedParams: readJsonStorage<StoredParamValues>(PARAMS_STORAGE_KEY, {}),
  skillStatuses: {},
  skillBannerDismissed: readBannerDismissed(),
  projectTargetsByCwd: {},

  refresh: async (opts) => {
    set({ loading: true });
    try {
      const projectPaths = collectKnownProjectPaths();
      const prevIds = new Set(get().items.map((a) => a.id));
      const wasLoaded = get().loaded;
      const list = await bridge.automationsList(projectPaths);

      const liveRuns: Record<string, AutomationRun> = {};
      for (const item of list) {
        if (item.lastRun?.status === "running") {
          liveRuns[item.id] = item.lastRun;
        }
      }

      const now = Date.now();
      const nextHighlights = { ...get().highlightedIds };
      for (const [k, ts] of Object.entries(nextHighlights)) {
        if (now - ts > 6000) delete nextHighlights[k];
      }
      if (wasLoaded && opts?.highlightNew) {
        for (const item of list) {
          if (!prevIds.has(item.id)) {
            nextHighlights[item.id] = now;
          }
        }
      }

      set((state) => {
        const selectedStillExists = state.selectedId && list.some((a) => a.id === state.selectedId);
        return {
          items: list,
          loaded: true,
          loading: false,
          liveRuns,
          highlightedIds: nextHighlights,
          selectedId: selectedStillExists ? state.selectedId : (list[0]?.id ?? null),
        };
      });
      return list;
    } catch {
      set({ loading: false, loaded: true });
      return get().items;
    }
  },

  refreshSkills: async () => {
    const entries = await Promise.all(
      AUTOMATION_SKILL_HOSTS.map(async ({ id }) => {
        try {
          const status = await bridge.builtinSkill("helm-automation", id, "status");
          return [id, status] as const;
        } catch {
          return [id, undefined] as const;
        }
      }),
    );
    const next: Partial<Record<SkillTargetHost, SkillInstallation>> = {};
    for (const [id, status] of entries) {
      if (status) next[id] = status;
    }
    set({ skillStatuses: next });
  },

  loadProjectTargets: async (cwd) => {
    if (!cwd) return [];
    try {
      const targets = await bridge.automationsProjectTargets(cwd);
      set((s) => ({
        projectTargetsByCwd: { ...s.projectTargetsByCwd, [cwd]: targets },
      }));
      return targets;
    } catch {
      return [];
    }
  },

  select: (id) => set({ selectedId: id }),

  loadRuns: async (automationId) => {
    try {
      const runs = await bridge.automationRuns(automationId);
      set((s) => ({
        runsByAutomation: { ...s.runsByAutomation, [automationId]: runs },
      }));
      return runs;
    } catch {
      return [];
    }
  },

  setParamValue: (automationId, key, value) => {
    set((state) => {
      const current = state.savedParams[automationId] ?? {};
      const next: StoredParamValues = {
        ...state.savedParams,
        [automationId]: { ...current, [key]: value },
      };
      writeJsonStorage(PARAMS_STORAGE_KEY, next);
      return { savedParams: next };
    });
  },

  setGroupOrder: (groupKey, orderedIds) => {
    set((state) => {
      const next: GroupOrderMap = { ...state.groupOrder, [groupKey]: orderedIds };
      writeJsonStorage(ORDER_STORAGE_KEY, next);
      return { groupOrder: next };
    });
  },

  dismissSkillBanner: () => {
    try {
      globalThis.localStorage?.setItem(SKILL_BANNER_DISMISSED_KEY, "1");
    } catch {
      // ignore
    }
    set({ skillBannerDismissed: true });
  },

  save: async (input) => {
    const saved = await bridge.automationSave(input, collectKnownProjectPaths());
    await get().refresh();
    set({ selectedId: saved.id });
    return saved;
  },

  remove: async (id) => {
    await bridge.automationDelete(id, collectKnownProjectPaths());
    await get().refresh();
  },

  trust: async (id) => {
    const updated = await bridge.automationTrust(id, collectKnownProjectPaths());
    set((s) => ({
      items: s.items.map((item) => (item.id === id ? updated : item)),
    }));
    return updated;
  },

  run: async (id, explicitParams) => {
    const state = get();
    const target = state.items.find((a) => a.id === id);
    const params = explicitParams ?? (target ? defaultParamValues(target, state.savedParams[id]) : {});
    const started = await bridge.automationRun(id, params, collectKnownProjectPaths());
    set((s) => {
      const prevRuns = s.runsByAutomation[id] ?? [];
      return {
        selectedId: id,
        liveRuns: { ...s.liveRuns, [id]: started },
        items: s.items.map((item) => (item.id === id ? { ...item, lastRun: started } : item)),
        runsByAutomation: {
          ...s.runsByAutomation,
          [id]: [started, ...prevRuns.filter((r) => r.runId !== started.runId)].slice(0, 20),
        },
      };
    });
    return started;
  },

  stop: async (runId) => {
    await bridge.automationStop(runId);
  },
}));

export function installAutomationListeners(): void {
  if (listenersInstalled) return;
  listenersInstalled = true;

  void useAutomations.getState().refresh();
  void useAutomations.getState().refreshSkills();

  void bridge.onAutomationsChanged(() => {
    void useAutomations.getState().refresh({ highlightNew: true });
  });

  void bridge.onAutomationRunUpdated((run) => {
    useAutomations.setState((state) => {
      const nextLive = { ...state.liveRuns };
      if (run.status === "running") {
        nextLive[run.automationId] = run;
      } else {
        delete nextLive[run.automationId];
      }
      const existingRuns = state.runsByAutomation[run.automationId];
      const updatedRuns = existingRuns
        ? [
            ...(existingRuns.some((r) => r.runId === run.runId)
              ? existingRuns.map((r) => (r.runId === run.runId ? run : r))
              : [run, ...existingRuns]),
          ].slice(0, 20)
        : undefined;
      return {
        liveRuns: nextLive,
        items: state.items.map((item) =>
          item.id === run.automationId ? { ...item, lastRun: run } : item,
        ),
        ...(updatedRuns
          ? {
              runsByAutomation: {
                ...state.runsByAutomation,
                [run.automationId]: updatedRuns,
              },
            }
          : {}),
      };
    });
    if (run.status !== "running") {
      // Refresh resolvedArtifacts existence flags when a run finishes.
      void useAutomations.getState().refresh();
    }
  });
}
