import { create } from "zustand";
import {
  findScheduleTargetSession,
  findScheduleTargetTab,
  hasScheduleSlot,
  isScheduleRuntimePending,
  isScheduleSessionDiscoveryPending,
  scheduleTabWaitReason,
  rejectsImages,
  sendScheduledMessage,
  setScheduleWakeCallback,
  useApp,
  WELCOME_TAB_ID,
  type AppState,
  type TabState,
} from "./app-store";
import { bridge } from "./bridge";
import type { AttachmentItem } from "./chat/composer-model";
import { msg } from "./locale";
import { routerPath } from "./router/ledger";
import {
  dueAt,
  isSessionSchedule,
  nextOccurrence,
  scheduleAttachmentIssue,
  validInput,
  validPlan,
  type ScheduleInput,
  type ScheduledMessage,
  type ScheduleRun,
  type ScheduleTarget,
} from "./schedule";
import { readAttachments, removeImages, storeAttachments } from "./schedule-images";

const STORAGE_KEY = "helm.scheduled-messages.v1";
const HISTORY_LIMIT = 20;

interface ScheduleState {
  plans: ScheduledMessage[];
  ready: boolean;
  storageError: boolean;
}

export const useSchedules = create<ScheduleState>(() => ({ plans: [], ready: false, storageError: false }));

interface ActiveRun {
  planId: string;
  runId: string;
  tabId: string;
  phase: "preparing" | "active";
}

const activeRuns = new Map<string, ActiveRun>();
const reading = new Set<ScheduledMessage>();
let scheduleWake: (() => void) | null = null;

function tabDisplayTitle(tab: TabState): string {
  return (
    tab.title ||
    tab.chat.items.find((item) => item.kind === "user")?.text.slice(0, 52) ||
    tab.startingPrompt?.slice(0, 52) ||
    ""
  ).trim();
}

export function scheduleTargetForTab(
  tab: TabState,
  state: Pick<AppState, "workspace"> = useApp.getState(),
): ScheduleTarget | undefined {
  if (!tab.id || tab.id === WELCOME_TAB_ID || !tab.chat.sessionId) return undefined;
  const alias = state.workspace.sessionAliases[tab.chat.sessionId] ?? state.workspace.sessionAliases[tab.id];
  const title = (alias || tabDisplayTitle(tab)).trim();
  return {
    kind: "session",
    tabId: tab.id,
    sessionId: tab.chat.sessionId,
    ...(title ? { title } : {}),
  };
}

export function resolveScheduleTargetTitle(
  plan: Pick<ScheduledMessage, "cwd" | "runtime" | "target">,
  state: Pick<AppState, "tabs" | "sessions" | "workspace"> = useApp.getState(),
): string {
  if (!isSessionSchedule(plan)) return "";
  const liveTab = findScheduleTargetTab(state, plan);
  const summary = findScheduleTargetSession(state, plan);
  const aliases = state.workspace.sessionAliases;
  const alias =
    (plan.target.sessionId && aliases[plan.target.sessionId]) ||
    (liveTab?.chat.sessionId && aliases[liveTab.chat.sessionId]) ||
    (liveTab && aliases[liveTab.id]) ||
    (plan.target.tabId && aliases[plan.target.tabId]);
  const savedTitle = plan.target.title && plan.target.title !== "新会话" ? plan.target.title : "";
  return alias || (liveTab ? tabDisplayTitle(liveTab) : "") || summary?.title || savedTitle || msg("当前会话");
}

export function isScheduleTargetAvailable(
  plan: Pick<ScheduledMessage, "cwd" | "runtime" | "target">,
  state: Pick<
    AppState,
    "tabs" | "sessions" | "booted" | "switchingGuard" | "sessionsLoaded" | "plugins" | "pluginsLoaded" | "harnessStatuses"
  > = useApp.getState(),
): boolean {
  if (!isSessionSchedule(plan)) return true;
  if (findScheduleTargetTab(state, plan)) return true;
  if (plan.target.sessionId && findScheduleTargetSession(state, plan)) return true;
  if (plan.target.sessionId && isScheduleSessionDiscoveryPending(plan.runtime.harness, state)) return true;
  return false;
}

function sameSessionTarget(
  a: Pick<ScheduledMessage, "cwd" | "runtime" | "target">,
  b: Pick<ScheduledMessage, "cwd" | "runtime" | "target">,
): boolean {
  if (!isSessionSchedule(a) || !isSessionSchedule(b)) return false;
  return (
    a.runtime.harness === b.runtime.harness &&
    a.cwd === b.cwd &&
    a.target.sessionId === b.target.sessionId
  );
}

function hasCompetingSessionRun(plan: ScheduledMessage, plans: readonly ScheduledMessage[]): boolean {
  if (!isSessionSchedule(plan)) return false;
  for (const other of plans) {
    if (other === plan || other.id === plan.id) continue;
    if (!sameSessionTarget(plan, other)) continue;
    if (other.runs[0]?.status === "running" || reading.has(other)) return true;
  }
  return false;
}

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
  activeRuns.clear();
  reading.clear();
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

function discardImages(items?: AttachmentItem[]) {
  void removeImages(items).catch(() => useApp.getState().showToast(msg("未能清理定时消息的本地图片"), "warn"));
}

function enrichTargetFromLiveTab(input: ScheduleInput, state: AppState): ScheduleTarget | undefined {
  if (!isSessionSchedule(input)) return undefined;
  const liveTab = findScheduleTargetTab(state, input);
  if (!liveTab) return input.target;
  const sessionId = liveTab.chat.sessionId || input.target.sessionId;
  const alias = state.workspace.sessionAliases[sessionId] ?? state.workspace.sessionAliases[liveTab.id];
  const savedTitle = input.target.title && input.target.title !== "新会话" ? input.target.title : "";
  const title = (alias || tabDisplayTitle(liveTab) || savedTitle).trim();
  return {
    kind: "session",
    tabId: liveTab.id,
    sessionId,
    ...(title ? { title } : {}),
  };
}

export async function saveSchedule(input: ScheduleInput, id?: string, now?: number): Promise<boolean> {
  if (!validInput(input) || routerPath(input.cwd) || scheduleAttachmentIssue(input.runtime.harness, input.attachments)) return false;
  const initialState = useApp.getState();
  if (isSessionSchedule(input)) {
    const liveTab = findScheduleTargetTab(initialState, input);
    if (liveTab && rejectsImages(liveTab) && input.attachments?.some(item => item.kind === "image")) return false;
  }
  let attachments: AttachmentItem[] | undefined;
  if (input.attachments?.length) {
    try {
      attachments = await storeAttachments(input.attachments);
    } catch {
      return false;
    }
  }
  // A send, edit or deletion could have happened while the images were being saved.
  const { plans, ready, storageError } = useSchedules.getState();
  const previous = plans.find(plan => plan.id === id);
  const cursor = now ?? Date.now();
  const latestState = useApp.getState();
  const target = enrichTargetFromLiveTab(input, latestState);
  const liveTab = target ? findScheduleTargetTab(latestState, { ...input, target }) : undefined;
  if (
    !ready ||
    storageError ||
    (id && !previous) ||
    routerPath(input.cwd) ||
    nextOccurrence(input.rule, cursor) === null ||
    (liveTab && rejectsImages(liveTab) && attachments?.some(item => item.kind === "image"))
  ) {
    discardImages(attachments);
    return false;
  }
  const saved: ScheduledMessage = {
    ...input,
    ...(target ? { target } : {}),
    attachments,
    id: previous?.id ?? crypto.randomUUID(),
    cursor,
    antigravityAutoSend: input.runtime.harness === "antigravity" ? true : undefined,
    status: previous?.status === "paused" ? "paused" : "active",
    runs: previous?.runs ?? [],
  };
  const ok = persist(previous ? plans.map(plan => plan === previous ? saved : plan) : [saved, ...plans]);
  discardImages(ok ? previous?.attachments : attachments);
  return ok;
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
  const { plans } = useSchedules.getState();
  const removed = plans.find(plan => plan.id === id);
  if (!persist(plans.filter(plan => plan.id !== id))) return false;
  for (const [runId, active] of activeRuns) {
    if (active.planId === id) activeRuns.delete(runId);
  }
  discardImages(removed?.attachments);
  return true;
}

function matchesRun(run: ScheduleRun | undefined, runId: string, tabId?: string): run is ScheduleRun {
  if (!run || run.status !== "running") return false;
  if (run.id) return run.id === runId;
  return Boolean(tabId && run.tabId === tabId);
}

function updateRunTarget(planId: string, runId: string, tabId: string, sessionId?: string) {
  const { plans } = useSchedules.getState();
  const plan = plans.find(item => item.id === planId);
  const run = plan?.runs[0];
  if (!plan || !matchesRun(run, runId, run?.tabId)) return;
  const nextRun: ScheduleRun = {
    ...run,
    tabId,
    ...(sessionId ? { sessionId } : {}),
  };
  const nextTarget = isSessionSchedule(plan)
    ? {
        ...plan.target,
        tabId,
        ...(sessionId ? { sessionId } : {}),
      }
    : undefined;
  const runChanged = nextRun.tabId !== run.tabId || nextRun.sessionId !== run.sessionId;
  const targetChanged = Boolean(
    nextTarget &&
      (nextTarget.tabId !== plan.target?.tabId || nextTarget.sessionId !== plan.target?.sessionId),
  );
  if (!runChanged && !targetChanged) return;
  persist(plans.map(item => item === plan ? {
    ...plan,
    ...(nextTarget ? { target: nextTarget } : {}),
    runs: [nextRun, ...plan.runs.slice(1)],
  } : item));
}

function recordRun(planId: string, runId: string, update: Partial<ScheduleRun>) {
  const { plans } = useSchedules.getState();
  const plan = plans.find(item => item.id === planId);
  const run = plan?.runs[0];
  if (!plan || !matchesRun(run, runId, update.tabId)) {
    if (update.status && update.status !== "running") activeRuns.delete(runId);
    return;
  }
  const next = { ...run, ...update };
  if (next.status !== "running") activeRuns.delete(runId);
  const nextTarget =
    isSessionSchedule(plan) && next.sessionId && !plan.target.sessionId
      ? { ...plan.target, sessionId: next.sessionId }
      : plan.target;
  if (
    next.status === run.status &&
    next.sessionId === run.sessionId &&
    next.tabId === run.tabId &&
    nextTarget === plan.target
  ) {
    return;
  }
  if (next.status === "failed") {
    useApp.getState().showToast(msg("定时消息「{title}」发送失败，请查看运行历史", { title: plan.title }), "error");
  }
  persist(plans.map(item => item === plan ? {
    ...plan,
    ...(nextTarget ? { target: nextTarget } : {}),
    runs: [next, ...plan.runs.slice(1)],
  } : item));
}

function observeRun(planId: string, runId: string, tabId: string, tab?: TabState, settled = false) {
  const active = activeRuns.get(runId);
  if (active) {
    if (active.phase === "preparing") {
      if (tab && tab.task?.scheduleRunId === runId) {
        active.phase = "active";
      } else if (!settled) {
        return;
      } else {
        recordRun(planId, runId, {
          tabId,
          status: "interrupted",
          ...(tab?.chat.sessionId && { sessionId: tab.chat.sessionId }),
        });
        return;
      }
    }
    if (!tab) {
      recordRun(planId, runId, { tabId, status: "interrupted" });
      return;
    }
    if (tab.task?.scheduleRunId !== runId) {
      recordRun(planId, runId, {
        tabId,
        status: "interrupted",
        ...(tab.chat.sessionId && { sessionId: tab.chat.sessionId }),
      });
      return;
    }
  }
  const abortedIdle = Boolean(
    tab &&
      (settled || active?.phase === "active") &&
      tab.chat.status === "idle" &&
      !tab.sending &&
      !tab.startingPrompt,
  );
  const status = !tab ? "interrupted"
    : tab.lastError || tab.task?.failedAt ? "failed"
    : tab.task?.finished ? "completed"
    : tab.task?.paused || (tab.chat.status === "exited" && tab.sending !== "reconnecting") || abortedIdle ? "interrupted"
    : "running";
  recordRun(planId, runId, {
    tabId,
    status,
    ...(tab?.chat.sessionId && { sessionId: tab.chat.sessionId }),
    ...(status === "failed" && { error: tab?.task?.error?.slice(0, 400) }),
    ...(status === "failed" && tab?.task?.deliveryUncertain && { issue: "uncertain" as const }),
  });
}

function bindScheduledSessionTargets(
  tabs: Record<string, TabState>,
  previousTabs: Record<string, TabState>,
) {
  const { plans, ready, storageError } = useSchedules.getState();
  if (!ready || storageError || plans.length === 0) return;
  let changed = false;
  const nextPlans = plans.map((plan) => {
    if (!isSessionSchedule(plan)) return plan;
    const target = plan.target;
    const byTabId = target.tabId ? tabs[target.tabId] : undefined;
    if (byTabId && byTabId.harness === plan.runtime.harness && byTabId.cwd === plan.cwd) {
      const prevTab = previousTabs[byTabId.id];
      // Claude rewind to an earlier turn on the same tab can produce a replacement sessionId.
      // If rewound all the way to empty (no sessionId), keep the prior sessionId so the plan
      // stays schema-valid and explicitly reports the original session missing instead of
      // binding to an uninitialized blank tab.
      if (
        prevTab &&
        prevTab.chat.sessionId === target.sessionId &&
        byTabId.chat.sessionId &&
        byTabId.chat.sessionId !== prevTab.chat.sessionId
      ) {
        changed = true;
        return {
          ...plan,
          target: {
            ...target,
            tabId: byTabId.id,
            sessionId: byTabId.chat.sessionId,
          },
        };
      }
      return plan;
    }
    // If a closed session was reopened under a new tabId, track the live tabId.
    if (target.sessionId) {
      const reopened = Object.values(tabs).find(
        (t) =>
          t.harness === plan.runtime.harness &&
          t.cwd === plan.cwd &&
          t.chat.sessionId === target.sessionId,
      );
      if (reopened && reopened.id !== target.tabId) {
        changed = true;
        return {
          ...plan,
          target: { ...target, tabId: reopened.id },
        };
      }
    }
    return plan;
  });
  if (changed) persist(nextPlans);
}

// The scheduler and its status label share the same blocking conditions.
export function scheduleWaitReason(plan: ScheduledMessage, plans: readonly ScheduledMessage[]) {
  if (plan.runs[0]?.status === "running") return "previous";
  if (isScheduleRuntimePending(plan.runtime.harness)) return "runtime";
  const state = useApp.getState();
  if (!isSessionSchedule(plan)) return hasScheduleSlot("") ? null : "slot";
  if (hasCompetingSessionRun(plan, plans)) return "previous";
  const target = findScheduleTargetTab(state, plan);
  if (target) return scheduleTabWaitReason(state, target) ?? (hasScheduleSlot(target.id) ? null : "slot");
  if (plan.target.sessionId) {
    if (isScheduleSessionDiscoveryPending(plan.runtime.harness)) return "history";
    if (findScheduleTargetSession(state, plan) && !hasScheduleSlot("")) return "slot";
  }
  // A missing session should surface a delivery error instead of waiting forever.
  return null;
}

export function scheduleWaitLabel(plan: ScheduledMessage, plans: readonly ScheduledMessage[]): string {
  switch (scheduleWaitReason(plan, plans)) {
    case "permission": return msg("等待你确认权限");
    case "history": return msg("正在恢复原会话");
    case "permissionChange": return msg("正在切换会话权限");
    case "reply": return msg("等待当前回复完成");
    case "session": return msg("等待原会话就绪");
    case "queue": return msg("等待原会话的排队消息处理完毕");
    case "previous": return msg("等待上一次定时任务结束");
    case "runtime": return msg("正在检查运行环境");
    case "slot": return msg("等待可用运行名额");
    default: return plan.attachments?.length ? msg("正在检查附件") : msg("正在准备发送");
  }
}

// Only the same, still-active plan can be claimed after loading its attachments.
// Reserve the slot synchronously with the claim, as for ordinary text sends.
function claim(plan: ScheduledMessage, now: number, attachments?: AttachmentItem[], error?: string) {
  const { plans, ready, storageError } = useSchedules.getState();
  if (!ready || storageError || !plans.includes(plan) || isScheduleRuntimePending(plan.runtime.harness)) return;
  if (error) {
    if (plan.runs[0]?.status === "running") return;
  } else if (scheduleWaitReason(plan, plans)) {
    return;
  }

  const state = useApp.getState();
  const runId = crypto.randomUUID();
  const liveTab = isSessionSchedule(plan) ? findScheduleTargetTab(state, plan) : undefined;
  const tabId = isSessionSchedule(plan)
    ? (liveTab?.id ?? plan.target.tabId ?? "")
    : "tab-" + crypto.randomUUID();
  const sessionId = isSessionSchedule(plan)
    ? (liveTab?.chat.sessionId ?? plan.target.sessionId)
    : undefined;
  const run: ScheduleRun = {
    id: runId,
    at: now,
    tabId,
    cwd: plan.cwd,
    harness: plan.runtime.harness,
    ...(sessionId ? { sessionId } : {}),
    status: "running",
  };
  const nextTarget = isSessionSchedule(plan)
    ? {
        ...plan.target,
        ...(liveTab ? { tabId: liveTab.id } : {}),
        ...(sessionId ? { sessionId } : {}),
      }
    : undefined;
  const claimed: ScheduledMessage = {
    ...plan,
    ...(nextTarget ? { target: nextTarget } : {}),
    cursor: now,
    status: plan.rule.frequency === "once" ? "completed" : "active",
    runs: [run, ...plan.runs].slice(0, HISTORY_LIMIT),
  };

  activeRuns.set(runId, { planId: plan.id, runId, tabId, phase: "preparing" });
  if (!persist(plans.map(item => item === plan ? claimed : item))) {
    activeRuns.delete(runId);
    return;
  }
  if (error) return recordRun(plan.id, runId, { tabId, status: "failed", issue: "attachment", error });
  const attachmentIssue = scheduleAttachmentIssue(claimed.runtime.harness, attachments);
  if (attachmentIssue) {
    return recordRun(plan.id, runId, { tabId, status: "failed", issue: "attachment", error: attachmentIssue });
  }

  void sendScheduledMessage(tabId, { ...claimed, attachments }, {
    runId,
    onTargetTab: (actualTabId, actualSessionId) => {
      const active = activeRuns.get(runId);
      if (active) active.tabId = actualTabId;
      updateRunTarget(plan.id, runId, actualTabId, actualSessionId);
    },
  }).then(() => {
    const active = activeRuns.get(runId);
    if (!active) return;
    const latestTab = active.tabId ? useApp.getState().tabs[active.tabId] : undefined;
    observeRun(plan.id, runId, active.tabId, latestTab, true);
  }).catch((err) => {
    recordRun(plan.id, runId, {
      tabId: activeRuns.get(runId)?.tabId ?? tabId,
      status: "failed",
      error: String(err instanceof Error ? err.message : err).slice(0, 400),
    });
  });
}

async function prepareDelivery(plan: ScheduledMessage, now: number, items: AttachmentItem[]) {
  reading.add(plan);
  try {
    // Files are live references. Images, including screenshots, have local snapshots.
    for (const item of items) {
      if (item.kind === "image") continue;
      try {
        await bridge.inspectFile(item.path!);
      } catch {
        return claim(plan, now, undefined, msg("找不到定时消息的文件，请重新添加：{name}", { name: item.name }));
      }
    }
    const loaded = await readAttachments(items).catch(() => undefined);
    if (!loaded || loaded.some(item => item.kind === "image" && !item.data)) {
      return claim(plan, now, undefined, msg("无法读取定时消息的图片，请重新添加"));
    }
    claim(plan, now, loaded);
  } finally {
    reading.delete(plan);
    scheduleWake?.();
  }
}

export function runDueMessages(now = Date.now()) {
  const { plans, ready, storageError } = useSchedules.getState();
  if (!ready || storageError) return;
  const due = plans.filter(plan => (dueAt(plan) ?? Infinity) <= now)
    .sort((a, b) => dueAt(a)! - dueAt(b)!);
  for (const plan of due) {
    const currentPlans = useSchedules.getState().plans;
    if (!currentPlans.includes(plan)) continue;
    if (scheduleWaitReason(plan, currentPlans)) continue;
    if (!plan.attachments?.length) claim(plan, now);
    else if (!reading.has(plan)) void prepareDelivery(plan, now, plan.attachments);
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
  scheduleWake = wake;
  setScheduleWakeCallback(wake);
  const offApp = useApp.subscribe((state, previous) => {
    if (state.tabs !== previous.tabs) {
      bindScheduledSessionTargets(state.tabs, previous.tabs);
      for (const plan of useSchedules.getState().plans) {
        const run = plan.runs[0];
        if (run?.status !== "running") continue;
        const runId = run.id ?? "";
        const observedTabId = (runId && activeRuns.get(runId)?.tabId) || run.tabId;
        if (!observedTabId) continue;
        if (state.tabs[observedTabId] === previous.tabs[observedTabId]) continue;
        observeRun(plan.id, runId, observedTabId, state.tabs[observedTabId]);
      }
    }
    if (blocked && (
      state.tabs !== previous.tabs ||
      state.sessions !== previous.sessions ||
      state.sessionsLoaded !== previous.sessionsLoaded ||
      state.switchingModeTabs !== previous.switchingModeTabs ||
      state.recallingTabs !== previous.recallingTabs ||
      state.forkingTabs !== previous.forkingTabs ||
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
    if (scheduleWake === wake) {
      scheduleWake = null;
      setScheduleWakeCallback(null);
    }
    offApp();
    offSchedules();
    window.removeEventListener("focus", wake);
    document.removeEventListener("visibilitychange", wake);
  };
}

export async function openScheduledChat(run: Pick<ScheduleRun, "tabId" | "cwd" | "harness" | "sessionId">) {
  const findTab = (state: ReturnType<typeof useApp.getState>) => {
    if (run.sessionId) {
      const bySession = Object.values(state.tabs).find(
        item => item.harness === run.harness && item.cwd === run.cwd && item.chat.sessionId === run.sessionId,
      );
      if (bySession) return bySession;
    }
    if (run.tabId) {
      const byTab = state.tabs[run.tabId];
      if (
        byTab &&
        byTab.harness === run.harness &&
        byTab.cwd === run.cwd &&
        (!run.sessionId || byTab.chat.sessionId === run.sessionId)
      ) {
        return byTab;
      }
    }
    return undefined;
  };
  const findSession = (state: ReturnType<typeof useApp.getState>) =>
    run.sessionId
      ? state.sessions.find(item => (item.harness ?? "claude") === run.harness &&
          item.id === run.sessionId && item.cwd === run.cwd)
      : undefined;

  const state = useApp.getState();
  const tab = findTab(state);
  if (tab) return state.selectTab(tab.id);
  let session = findSession(state);
  if (!session && run.sessionId && run.harness === "claude") {
    await state.refreshSessions();
    const latest = useApp.getState();
    const latestTab = findTab(latest);
    if (latestTab) return latest.selectTab(latestTab.id);
    session = findSession(latest);
  }
  if (session) return useApp.getState().openSession(session);
  useApp.getState().showToast(msg("暂时找不到原会话，可能已被移除"), "warn");
}

export async function openScheduledTarget(plan: Pick<ScheduledMessage, "cwd" | "runtime" | "target">) {
  if (!isSessionSchedule(plan)) return;
  await openScheduledChat({
    tabId: plan.target.tabId ?? "",
    cwd: plan.cwd,
    harness: plan.runtime.harness,
    sessionId: plan.target.sessionId,
  });
}
