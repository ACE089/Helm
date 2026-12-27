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
import { notifyAutomationRun } from "./task-notifications";

const ORDER_STORAGE_KEY = "helm.automations.order";
const PARAMS_STORAGE_KEY = "helm.automations.params";
const SKILL_BANNER_DISMISSED_KEY = "helm.automations.skill-banner-dismissed";
const HIGHLIGHT_DURATION_MS = 6000;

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

const highlightTimers = new Map<string, ReturnType<typeof setTimeout>>();
const notifiedRunIds = new Set<string>();
const terminalRunsById = new Map<string, AutomationRun>();
let refreshSeq = 0;

function isTerminalRunStatus(status: AutomationRun["status"]): boolean {
  return status !== "running";
}

function rememberTerminalRun(run: AutomationRun): void {
  if (!isTerminalRunStatus(run.status)) return;
  terminalRunsById.set(run.runId, run);
  if (terminalRunsById.size > 200) {
    const oldest = terminalRunsById.keys().next().value;
    if (oldest) terminalRunsById.delete(oldest);
  }
}

function preferRun(existing: AutomationRun | undefined, incoming: AutomationRun): AutomationRun {
  const knownTerminal = terminalRunsById.get(incoming.runId);
  if (knownTerminal && !isTerminalRunStatus(incoming.status)) {
    return knownTerminal;
  }
  if (!existing || existing.runId !== incoming.runId) return incoming;
  // Never downgrade a completed/failed/stopped run back to "running" from a late IPC response or throttled event.
  if (isTerminalRunStatus(existing.status) && !isTerminalRunStatus(incoming.status)) {
    return existing;
  }
  return incoming;
}

function scheduleHighlightExpiry(id: string): void {
  const prev = highlightTimers.get(id);
  if (prev !== undefined) clearTimeout(prev);
  const timer = setTimeout(() => {
    highlightTimers.delete(id);
    useAutomations.setState((state) => {
      if (!Object.hasOwn(state.highlightedIds, id)) return state;
      const next = { ...state.highlightedIds };
      delete next[id];
      return { highlightedIds: next };
    });
  }, HIGHLIGHT_DURATION_MS);
  highlightTimers.set(id, timer);
}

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
    const hasRemembered = Boolean(remembered && Object.hasOwn(remembered, param.key));
    const rememberedVal = hasRemembered ? remembered![param.key] : undefined;

    if (param.type === "boolean") {
      if (rememberedVal === "1" || rememberedVal === "") {
        out[param.key] = rememberedVal;
      } else {
        out[param.key] = param.default === true ? "1" : "";
      }
      continue;
    }

    if (param.type === "select") {
      const opts = param.options ?? [];
      if (
        rememberedVal !== undefined &&
        (opts.includes(rememberedVal) || (rememberedVal === "" && param.required))
      ) {
        out[param.key] = rememberedVal;
        continue;
      }
      if (typeof param.default === "string" && opts.includes(param.default)) {
        out[param.key] = param.default;
      } else if (!param.required && opts.length > 0) {
        out[param.key] = opts[0];
      } else {
        out[param.key] = "";
      }
      continue;
    }

    if (rememberedVal !== undefined) {
      out[param.key] = rememberedVal;
    } else if (typeof param.default === "string") {
      out[param.key] = param.default;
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
  refreshSkillHost: (host: SkillTargetHost) => Promise<SkillInstallation | undefined>;
  setSkillStatus: (host: SkillTargetHost, status: SkillInstallation) => void;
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
    const seq = ++refreshSeq;
    set({ loading: true });
    try {
      const projectPaths = collectKnownProjectPaths();
      const prevIds = new Set(get().items.map((a) => a.id));
      const wasLoaded = get().loaded;
      const list = await bridge.automationsList(projectPaths);
      if (seq !== refreshSeq) {
        return get().items;
      }

      const reconciledList = list.map((item) => {
        if (!item.lastRun) return item;
        rememberTerminalRun(item.lastRun);
        const preferred = preferRun(undefined, item.lastRun);
        return preferred === item.lastRun ? item : { ...item, lastRun: preferred };
      });

      const liveRuns: Record<string, AutomationRun> = {};
      for (const item of reconciledList) {
        if (item.lastRun?.status === "running") {
          liveRuns[item.id] = item.lastRun;
        }
      }

      const now = Date.now();
      const nextHighlights = { ...get().highlightedIds };
      for (const [k, ts] of Object.entries(nextHighlights)) {
        if (now - ts >= HIGHLIGHT_DURATION_MS) delete nextHighlights[k];
      }
      const newlyHighlighted: string[] = [];
      if (wasLoaded && opts?.highlightNew) {
        for (const item of reconciledList) {
          if (!prevIds.has(item.id)) {
            nextHighlights[item.id] = now;
            newlyHighlighted.push(item.id);
          }
        }
      }

      set((state) => {
        const selectedStillExists = state.selectedId && reconciledList.some((a) => a.id === state.selectedId);
        // Reconcile cached run histories so terminal runs from disk are never left stuck in "running".
        let nextRunsByAutomation = state.runsByAutomation;
        let runsChanged = false;
        for (const item of reconciledList) {
          const cachedRuns = state.runsByAutomation[item.id];
          const last = item.lastRun;
          if (!cachedRuns || !last) continue;
          const idx = cachedRuns.findIndex((r) => r.runId === last.runId);
          if (idx >= 0) {
            const preferred = preferRun(cachedRuns[idx], last);
            if (preferred !== cachedRuns[idx]) {
              if (!runsChanged) {
                nextRunsByAutomation = { ...state.runsByAutomation };
                runsChanged = true;
              }
              const copy = [...cachedRuns];
              copy[idx] = preferred;
              nextRunsByAutomation[item.id] = copy;
            }
          } else if (cachedRuns.some((r) => r.status === "running")) {
            if (!runsChanged) {
              nextRunsByAutomation = { ...state.runsByAutomation };
              runsChanged = true;
            }
            nextRunsByAutomation[item.id] = [last, ...cachedRuns].slice(0, 20);
          }
        }
        return {
          items: reconciledList,
          loaded: true,
          loading: false,
          liveRuns,
          highlightedIds: nextHighlights,
          selectedId: selectedStillExists ? state.selectedId : (reconciledList[0]?.id ?? null),
          ...(runsChanged ? { runsByAutomation: nextRunsByAutomation } : {}),
        };
      });

      for (const id of newlyHighlighted) {
        scheduleHighlightExpiry(id);
      }
      return reconciledList;
    } catch {
      if (seq === refreshSeq) {
        set({ loading: false, loaded: true });
      }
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

  refreshSkillHost: async (host) => {
    try {
      const status = await bridge.builtinSkill("helm-automation", host, "status");
      set((s) => ({
        skillStatuses: { ...s.skillStatuses, [host]: status },
      }));
      return status;
    } catch {
      return get().skillStatuses[host];
    }
  },

  setSkillStatus: (host, status) => {
    set((s) => ({
      skillStatuses: { ...s.skillStatuses, [host]: status },
    }));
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
    const prevId = input.id;
    const saved = await bridge.automationSave(input, collectKnownProjectPaths());
    if (prevId && prevId !== saved.id) {
      set((state) => {
        const nextParams = { ...state.savedParams };
        if (Object.hasOwn(nextParams, prevId)) {
          nextParams[saved.id] = nextParams[prevId];
          delete nextParams[prevId];
          writeJsonStorage(PARAMS_STORAGE_KEY, nextParams);
        }
        const nextRuns = { ...state.runsByAutomation };
        if (nextRuns[prevId]) {
          nextRuns[saved.id] = nextRuns[prevId].map((r) => ({ ...r, automationId: saved.id }));
          delete nextRuns[prevId];
        }
        return { savedParams: nextParams, runsByAutomation: nextRuns };
      });
    }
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
    let effective = started;
    set((s) => {
      const prevRuns = s.runsByAutomation[id] ?? [];
      const existingInHistory = prevRuns.find((r) => r.runId === started.runId);
      const existingLast = s.items.find((a) => a.id === id)?.lastRun;
      effective = preferRun(existingInHistory, started);
      effective = preferRun(existingLast, effective);

      const nextLive = { ...s.liveRuns };
      if (effective.status === "running") {
        nextLive[id] = effective;
      } else {
        delete nextLive[id];
      }

      return {
        selectedId: id,
        liveRuns: nextLive,
        items: s.items.map((item) =>
          item.id === id ? { ...item, lastRun: preferRun(item.lastRun, effective) } : item,
        ),
        runsByAutomation: {
          ...s.runsByAutomation,
          [id]: [effective, ...prevRuns.filter((r) => r.runId !== effective.runId)].slice(0, 20),
        },
      };
    });
    return effective;
  },

  stop: async (runId) => {
    await bridge.automationStop(runId);
  },
}));

export function applyAutomationRunUpdate(run: AutomationRun): void {
  rememberTerminalRun(run);
  let notifiedName: string | null = null;
  useAutomations.setState((state) => {
    const item = state.items.find((a) => a.id === run.automationId);
    const existingRuns = state.runsByAutomation[run.automationId];
    const existingInHistory = existingRuns?.find((r) => r.runId === run.runId);
    const effective = preferRun(existingInHistory, preferRun(item?.lastRun, run));

    if (
      isTerminalRunStatus(effective.status) &&
      !notifiedRunIds.has(effective.runId)
    ) {
      notifiedRunIds.add(effective.runId);
      if (notifiedRunIds.size > 200) {
        const oldest = notifiedRunIds.values().next().value;
        if (oldest) notifiedRunIds.delete(oldest);
      }
      notifiedName = item?.name ?? null;
    }

    const nextLive = { ...state.liveRuns };
    if (effective.status === "running") {
      nextLive[effective.automationId] = effective;
    } else if (nextLive[effective.automationId]?.runId === effective.runId || !nextLive[effective.automationId]) {
      delete nextLive[effective.automationId];
    }

    const updatedRuns = existingRuns
      ? [
          ...(existingRuns.some((r) => r.runId === effective.runId)
            ? existingRuns.map((r) => (r.runId === effective.runId ? effective : r))
            : [effective, ...existingRuns]),
        ].slice(0, 20)
      : undefined;

    return {
      liveRuns: nextLive,
      items: state.items.map((a) =>
        a.id === effective.automationId ? { ...a, lastRun: preferRun(a.lastRun, effective) } : a,
      ),
      ...(updatedRuns
        ? {
            runsByAutomation: {
              ...state.runsByAutomation,
              [effective.automationId]: updatedRuns,
            },
          }
        : {}),
    };
  });

  if (notifiedName) {
    notifyAutomationRun(run, notifiedName);
  }
  if (isTerminalRunStatus(run.status)) {
    // Refresh resolvedArtifacts existence flags and run state when a run finishes.
    void useAutomations.getState().refresh();
  }
}

export function installAutomationListeners(): void {
  if (listenersInstalled) return;
  listenersInstalled = true;

  void useAutomations.getState().refresh();
  void useAutomations.getState().refreshSkills();

  void bridge.onAutomationsChanged(() => {
    void useAutomations.getState().refresh({ highlightNew: true });
  });

  void bridge.onAutomationRunUpdated((run) => {
    applyAutomationRunUpdate(run);
  });
}
