import { useApp, type SideChatPanelState, type SideChatThread, type TabState } from "./app-store";
import { useAutomations } from "./automations-store";
import { bridge, type AutomationRun } from "./bridge";
import { useRouter } from "./router/ledger";
import type { ScheduledMessage } from "./schedule";
import { useSchedules } from "./scheduled-messages";
import type { Settings } from "./settings";
import { groupOf } from "./tasks";

export interface SleepPreventionState {
  runningTasks: boolean;
  scheduledMessages: boolean;
}

export interface SleepPreventionSnapshot {
  settings: Pick<Settings, "preventSleepWhileRunning" | "preventSleepForSchedules">;
  tabs: Record<string, TabState>;
  sideChats: Record<string, SideChatPanelState>;
  routerBusy: boolean;
  automationRuns: Record<string, AutomationRun>;
  schedules: {
    plans: readonly ScheduledMessage[];
    storageError: boolean;
  };
}

function isTabRunning(tab: TabState): boolean {
  if (tab.live && tab.chat.shellTasks.some((task) => task.backgrounded)) return true;
  if (tab.chat.pending.length > 0) return false;
  return groupOf(tab) === "running" || Boolean(tab.sending);
}

function isSideChatThreadRunning(thread: SideChatThread): boolean {
  if (thread.live && thread.chat.shellTasks.some((task) => task.backgrounded)) return true;
  if (thread.chat.pending.length > 0) return false;
  return (
    thread.chat.status === "running" ||
    (thread.chat.status === "starting" &&
      Boolean(thread.live || thread.acpWaitingPrompt || thread.injectedPrompts?.length)) ||
    (thread.injectedPrompts?.length ?? 0) > 0
  );
}

export function hasRunningTasks(
  snapshot: Pick<SleepPreventionSnapshot, "tabs" | "sideChats" | "routerBusy" | "automationRuns" | "schedules">,
): boolean {
  if (snapshot.routerBusy) return true;
  for (const run of Object.values(snapshot.automationRuns)) {
    if (run.status === "running") return true;
  }
  for (const plan of snapshot.schedules.plans) {
    if (plan.runs[0]?.status === "running") return true;
  }
  for (const tab of Object.values(snapshot.tabs)) {
    if (isTabRunning(tab)) return true;
  }
  for (const panel of Object.values(snapshot.sideChats)) {
    for (const thread of panel.threads) {
      if (isSideChatThreadRunning(thread)) return true;
    }
  }
  return false;
}

export function hasActiveScheduledTasks(
  schedules: SleepPreventionSnapshot["schedules"],
): boolean {
  if (schedules.storageError) return false;
  return schedules.plans.some(
    (plan) => plan.status === "active" || plan.runs[0]?.status === "running",
  );
}

export function computeSleepPrevention(
  snapshot: SleepPreventionSnapshot,
): SleepPreventionState {
  return {
    runningTasks: snapshot.settings.preventSleepWhileRunning && hasRunningTasks(snapshot),
    scheduledMessages:
      snapshot.settings.preventSleepForSchedules && hasActiveScheduledTasks(snapshot.schedules),
  };
}

function sameState(a: SleepPreventionState, b: SleepPreventionState): boolean {
  return a.runningTasks === b.runningTasks && a.scheduledMessages === b.scheduledMessages;
}

function readDesiredState(): SleepPreventionState {
  const app = useApp.getState();
  const schedules = useSchedules.getState();
  const router = useRouter.getState();
  const automations = useAutomations.getState();
  return computeSleepPrevention({
    settings: app.settings,
    tabs: app.tabs,
    sideChats: app.sideChats,
    routerBusy: Boolean(router.busy),
    automationRuns: automations.liveRuns,
    schedules: {
      plans: schedules.plans,
      storageError: schedules.storageError,
    },
  });
}

export function installSleepPrevention(): () => void {
  let applied: SleepPreventionState = { runningTasks: false, scheduledMessages: false };
  let desired: SleepPreventionState = readDesiredState();
  let inFlight = false;
  let disposed = false;
  let releasePending = false;

  const releaseNow = () => {
    if (!applied.runningTasks && !applied.scheduledMessages) return;
    const apply = bridge.setSleepPrevention;
    applied = { runningTasks: false, scheduledMessages: false };
    if (!apply) return;
    void Promise.resolve()
      .then(() => apply(false, false))
      .catch(() => {});
  };

  const flush = () => {
    if (disposed || inFlight) return;
    const target = desired;
    if (sameState(applied, target)) return;
    const apply = bridge.setSleepPrevention;
    if (!apply) {
      applied = target;
      return;
    }
    inFlight = true;
    void Promise.resolve()
      .then(() => apply(target.runningTasks, target.scheduledMessages))
      .then(
        () => {
          applied = target;
        },
        () => {
          // Keep applied unchanged so a subsequent state transition retries without tight error loops.
        },
      )
      .finally(() => {
        inFlight = false;
        if (disposed) {
          if (releasePending) {
            releasePending = false;
            releaseNow();
          }
          return;
        }
        if (!sameState(applied, desired) && !sameState(target, desired)) {
          flush();
        }
      });
  };

  const sync = () => {
    if (disposed) return;
    const next = readDesiredState();
    if (sameState(desired, next)) return;
    desired = next;
    flush();
  };

  flush();

  const offApp = useApp.subscribe((state, prev) => {
    if (
      state.settings.preventSleepWhileRunning === prev.settings.preventSleepWhileRunning &&
      state.settings.preventSleepForSchedules === prev.settings.preventSleepForSchedules &&
      state.tabs === prev.tabs &&
      state.sideChats === prev.sideChats
    ) {
      return;
    }
    sync();
  });

  const offSchedules = useSchedules.subscribe((state, prev) => {
    if (state.plans === prev.plans && state.storageError === prev.storageError) return;
    sync();
  });

  const offRouter = useRouter.subscribe((state, prev) => {
    if (Boolean(state.busy) === Boolean(prev.busy)) return;
    sync();
  });

  const offAutomations = useAutomations.subscribe((state, prev) => {
    if (state.liveRuns === prev.liveRuns) return;
    sync();
  });

  return () => {
    disposed = true;
    offApp();
    offSchedules();
    offRouter();
    offAutomations();
    if (inFlight) {
      releasePending = true;
    } else {
      releaseNow();
    }
  };
}
