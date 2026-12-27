import { create } from "zustand";
import { hasScheduleSlot, isScheduleRuntimePending, sendScheduledMessage, useApp, type TabState } from "./app-store";
import { bridge } from "./bridge";
import { msg } from "./locale";
import { routerPath } from "./router/ledger";
import {
  dueAt, nextOccurrence, validInput, validPlan,
  type ScheduleInput, type ScheduledMessage, type ScheduleRun,
} from "./schedule";

const STORAGE_KEY = "helm.scheduled-messages.v1";
const HISTORY_LIMIT = 20;

interface ScheduleState {
  plans: ScheduledMessage[];
  ready: boolean;
  storageError: boolean;
}

export const useSchedules = create<ScheduleState>(() => ({ plans: [], ready: false, storageError: false }));

// A scheduled prompt is an explicit local user action. Never discover plans
// from a project or infer permission to send from a restored draft or queue.
function storageFailure() {
  if (!useSchedules.getState().storageError) {
    useSchedules.setState({ storageError: true });
    useApp.getState().showToast(msg("无法读写定时消息，已停止自动发送"), "error");
  }
  return false;
}

function persist(plans: ScheduledMessage[]): boolean {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(plans));
  } catch {
    return storageFailure();
  }
  useSchedules.setState({ plans, storageError: false, ready: true });
  return true;
}

export function loadSchedules() {
  try {
    const plans: ScheduledMessage[] = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
    if (!Array.isArray(plans) || !plans.every(validPlan) ||
        new Set(plans.map(plan => plan.id)).size !== plans.length) return storageFailure();
    let changed = false;
    for (const plan of plans) {
      for (const run of plan.runs) {
        if (run.status !== "running") continue;
        // A crash after claiming must not replay a possibly delivered prompt.
        run.status = "interrupted";
        changed = true;
      }
    }
    if (changed) return persist(plans);
    useSchedules.setState({ plans, storageError: false, ready: true });
    return true;
  } catch {
    return storageFailure();
  }
}

export function saveSchedule(input: ScheduleInput, id?: string, now = Date.now()): boolean {
  const { plans, ready } = useSchedules.getState();
  const previous = plans.find(plan => plan.id === id);
  if (!ready || (id && !previous) || !validInput(input) || routerPath(input.cwd) ||
      nextOccurrence(input.rule, now) === null) return false;
  const saved: ScheduledMessage = {
    ...input, id: previous?.id ?? crypto.randomUUID(), cursor: now,
    status: previous?.status === "paused" ? "paused" : "active",
    runs: previous?.runs ?? [],
  };
  return persist(previous ? plans.map(plan => plan === previous ? saved : plan) : [saved, ...plans]);
}

export function pauseSchedule(id: string, paused: boolean, now = Date.now()): boolean {
  const { plans } = useSchedules.getState();
  const target = plans.find(plan => plan.id === id);
  if (!target || target.status === "completed") return false;
  if (!paused && nextOccurrence(target.rule, now) === null) {
    useApp.getState().showToast(msg("发送时间已过，请重新设置时间"), "warn");
    return false;
  }
  return persist(plans.map(plan => plan === target ?
    { ...plan, status: paused ? "paused" : "active", cursor: now } : plan));
}

export function deleteSchedule(id: string) {
  return persist(useSchedules.getState().plans.filter(plan => plan.id !== id));
}

function recordRun(id: string, update: Partial<ScheduleRun>) {
  const { plans } = useSchedules.getState();
  const plan = plans.find(item => item.id === id);
  const run = plan?.runs[0];
  if (!plan || !run || run.status !== "running" || run.tabId !== update.tabId) return;
  const next = { ...run, ...update };
  if (next.status === run.status && next.sessionId === run.sessionId) return;
  if (next.status === "failed") {
    useApp.getState().showToast(msg("定时消息「{title}」发送失败，请查看运行历史", { title: plan.title }), "error");
  }
  persist(plans.map(item => item === plan ? { ...plan, runs: [next, ...plan.runs.slice(1)] } : item));
}

function observeRun(id: string, tabId: string, tab?: TabState) {
  const status = !tab ? "interrupted" : tab.lastError || tab.task?.failedAt ? "failed"
    : tab.task?.finished ? "completed"
    : tab.task?.paused || tab.chat.status === "exited" ? "interrupted" : "running";
  recordRun(id, {
    tabId, status,
    ...(tab?.chat.sessionId && { sessionId: tab.chat.sessionId }),
    ...(status === "failed" && { error: tab?.task?.error?.slice(0, 400) }),
  });
}

// Claim synchronously before any async launch. Advancing from now collapses
// sleep or downtime into a single send instead of draining stale occurrences.
export function runDueMessages(now = Date.now()) {
  const { plans, ready, storageError } = useSchedules.getState();
  if (!ready || storageError) return;
  const due = plans.filter(plan => (dueAt(plan) ?? Infinity) <= now)
    .sort((a, b) => dueAt(a)! - dueAt(b)!);
  for (const plan of due) {
    if (plan.runs[0]?.status === "running") continue;
    if (isScheduleRuntimePending(plan.runtime.harness)) continue;
    if (!hasScheduleSlot()) break;
    const current = useSchedules.getState().plans;
    if (!current.includes(plan)) continue;
    const tabId = "tab-" + crypto.randomUUID();
    const run: ScheduleRun = { at: now, tabId, cwd: plan.cwd, harness: plan.runtime.harness, status: "running" };
    const claimed: ScheduledMessage = {
      ...plan, cursor: now, status: plan.rule.frequency === "once" ? "completed" : "active",
      runs: [run, ...plan.runs].slice(0, HISTORY_LIMIT),
    };
    if (!persist(current.map(item => item === plan ? claimed : item))) return;
    void sendScheduledMessage(tabId, plan).catch(error => {
      recordRun(plan.id, { tabId, status: "failed", error: String(error instanceof Error ? error.message : error).slice(0, 400) });
    });
  }
}

export function installSchedules() {
  let disposed = false;
  let waiting = false;
  let queued = false;
  let blocked = false;
  const check = () => {
    queued = false;
    if (disposed) return;
    runDueMessages();
    const { plans, storageError } = useSchedules.getState();
    const now = Date.now();
    blocked = plans.some(plan => (dueAt(plan) ?? Infinity) <= now);
    if (waiting || storageError || !plans.some(plan => plan.status === "active")) return;
    waiting = true;
    void bridge.waitForScheduleMinute()
      .catch(() => new Promise(resolve => setTimeout(resolve, 60_000 - Date.now() % 60_000)))
      .then(() => { waiting = false; check(); });
  };
  const wake = () => {
    if (queued || disposed) return;
    queued = true;
    queueMicrotask(check);
  };
  const offApp = useApp.subscribe((state, previous) => {
    if (state.tabs !== previous.tabs) {
      for (const plan of useSchedules.getState().plans) {
        const run = plan.runs[0];
        if (run?.status !== "running" || state.tabs[run.tabId] === previous.tabs[run.tabId]) continue;
        observeRun(plan.id, run.tabId, state.tabs[run.tabId]);
      }
    }
    if (blocked && (
      state.tabs !== previous.tabs ||
      state.settings !== previous.settings ||
      state.switchingGuard !== previous.switchingGuard ||
      state.guard !== previous.guard ||
      state.guardEnabled !== previous.guardEnabled ||
      state.localClaudeBin !== previous.localClaudeBin ||
      state.plugins !== previous.plugins ||
      state.pluginsLoaded !== previous.pluginsLoaded ||
      state.harnessStatuses !== previous.harnessStatuses ||
      state.detectingHarnesses !== previous.detectingHarnesses
    )) wake();
  });
  const offSchedules = useSchedules.subscribe(wake);
  window.addEventListener("focus", wake);
  document.addEventListener("visibilitychange", wake);
  loadSchedules();
  return () => {
    disposed = true;
    offApp();
    offSchedules();
    window.removeEventListener("focus", wake);
    document.removeEventListener("visibilitychange", wake);
  };
}

export async function openScheduledChat(run: ScheduleRun) {
  const findTab = (state: ReturnType<typeof useApp.getState>) =>
    Object.values(state.tabs).find(item => item.harness === run.harness && item.cwd === run.cwd &&
      (item.id === run.tabId || (run.sessionId && item.chat.sessionId === run.sessionId)));
  const findSession = (state: ReturnType<typeof useApp.getState>) =>
    run.sessionId
      ? state.sessions.find(item => (item.harness ?? "claude") === run.harness &&
          item.id === run.sessionId && item.cwd === run.cwd)
      : undefined;

  const state = useApp.getState();
  const tab = findTab(state);
  if (tab) return state.selectTab(tab.id);
  let session = findSession(state);
  if (!session && run.sessionId) {
    await state.refreshSessions();
    const latest = useApp.getState();
    const latestTab = findTab(latest);
    if (latestTab) return latest.selectTab(latestTab.id);
    session = findSession(latest);
  }
  if (session) return useApp.getState().openSession(session);
  useApp.getState().showToast(msg("暂时找不到原会话，可能已被移除"), "warn");
}
