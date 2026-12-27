import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useApp, type AppState } from "./app-store";
import type { Settings } from "./settings";
import { taskKey } from "./tasks";
import { harnessLabel } from "./harness";
import { msg } from "./locale";

export function automationRunNotification(
  run: { automationId: string; status: string },
  automationName: string,
  settings: Pick<Settings, "taskDone" | "taskErrors">,
): { key: string; title: string } | null {
  if (run.status === "succeeded") {
    if (!settings.taskDone) return null;
    return {
      key: `automation:${run.automationId}`,
      title: msg("{name} 已完成", { name: automationName }),
    };
  }
  if (run.status === "failed") {
    if (!settings.taskErrors) return null;
    return {
      key: `automation:${run.automationId}`,
      title: msg("{name} 运行失败", { name: automationName }),
    };
  }
  if (run.status === "timeout") {
    if (!settings.taskErrors) return null;
    return {
      key: `automation:${run.automationId}`,
      title: msg("{name} 运行超时", { name: automationName }),
    };
  }
  return null;
}

export function notifyAutomationRun(
  run: { automationId: string; status: string },
  automationName: string,
): void {
  if (!isTauri()) return;
  const { settings } = useApp.getState();
  const notice = automationRunNotification(run, automationName, settings);
  if (!notice) return;
  void invoke("task_notification", {
    ...notice,
    backgroundOnly: settings.taskBackground,
  }).catch(() => {});
}

export function taskNotifications(state: AppState, previous: AppState) {
  const notices: { key: string; title: string }[] = [];
  for (const tab of Object.values(state.tabs)) {
    const prev = previous.tabs[tab.id];
    if (!prev || prev === tab) continue;
    const { settings } = state;
    const add = (label: string) =>
      notices.push({ key: taskKey(tab), title: harnessLabel(tab.harness) + " · " + label });
    if (settings.taskPending && tab.chat.pending.some((r) => !prev.chat.pending.includes(r))) add(msg("有请求等待处理"));
    if (settings.taskErrors && tab.lastError && !prev.lastError) add(msg("任务异常"));
    if (
      settings.taskDone &&
      tab.task?.finished &&
      tab.task.finished !== prev.task?.finished &&
      !prev.queuedPrompts.length &&
      !tab.queuedPrompts.length &&
      !tab.injectedPrompts.length &&
      !tab.lastError
    )
      add(msg("任务完成"));
  }
  return notices;
}

export function installTaskNotifications() {
  if (!isTauri()) return;
  let badge = -1;
  const refreshBadge = (state: AppState) => {
    const count = state.settings.taskBadge
      ? Object.values(state.tabs).reduce((n, t) => n + t.chat.pending.length, 0)
      : 0;
    if (count !== badge) {
      badge = count;
      void invoke("task_badge", { count }).catch(() => {
        badge = -1;
      });
    }
  };
  refreshBadge(useApp.getState());
  useApp.subscribe((state, prev) => {
    if (state.tabs === prev.tabs && state.settings === prev.settings) return;
    refreshBadge(state);
    for (const notice of taskNotifications(state, prev)) {
      void invoke("task_notification", { ...notice, backgroundOnly: state.settings.taskBackground }).catch(() => {});
    }
  });
  const open = async () => {
    const key = await invoke<string | null>("take_task_target");
    if (!key) return;
    if (key.startsWith("automation:")) {
      useApp.getState().showAutomations(key.slice("automation:".length));
    } else {
      useApp.getState().showTasks(key);
    }
  };
  void listen("task-click", open).then(open);
}
