import type { TabState } from "./app-store";
import type { HarnessId } from "./harness";
import { taskKey, taskTitle, type Completion } from "./tasks";

export interface CompletedTask {
  key: string;
  tabId: string;
  sessionId?: string;
  harness: HarnessId;
  cwd: string;
  title: string;
  result: Completion;
}

export function completedTask(tab: TabState, result: Completion): CompletedTask {
  return {
    key: taskKey(tab),
    tabId: tab.id,
    sessionId: tab.chat.sessionId,
    harness: tab.harness,
    cwd: tab.cwd,
    title: taskTitle(tab),
    result,
  };
}

// A separate store avoids rewriting the entire history on each streaming update.
let database: Promise<IDBDatabase> | undefined;
function openHistory() {
  return (database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("helm-completed-tasks", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("sessions", { keyPath: "key" });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }));
}

export async function loadCompleted(): Promise<CompletedTask[]> {
  if (typeof indexedDB === "undefined") return [];
  const db = await openHistory();
  return new Promise((resolve, reject) => {
    const request = db.transaction("sessions").objectStore("sessions").getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function saveCompleted(change: CompletedTask | string) {
  if (typeof indexedDB === "undefined") return;
  const db = await openHistory();
  return new Promise<void>((resolve, reject) => {
    const transaction = db.transaction("sessions", "readwrite");
    const store = transaction.objectStore("sessions");
    if (typeof change === "string") store.delete(change);
    else store.put(change);
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
  });
}
