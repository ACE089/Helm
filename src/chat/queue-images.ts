import type { AppState } from "../app-store";
import { withImages } from "../schedule-images";
import { pendingQueueRows } from "../tasks";
import { attachmentsToUserImages, type AttachmentItem } from "./composer-model";

const DATABASE = "helm-queue-images";
type QueueState = Pick<AppState, "tabs" | "sideChats">;
type Images = Map<string, string | undefined>;

export function missingQueueImage(items?: AttachmentItem[]) {
  return items?.some(item => item.kind === "image" && (!item.mediaType || !item.data));
}

export function queueImages(state: QueueState): Images {
  const images: Images = new Map();
  for (const tab of Object.values(state.tabs)) {
    for (const owner of [tab, ...(state.sideChats[tab.id]?.threads ?? [])]) {
      for (const row of pendingQueueRows(owner)) {
        for (const item of row.attachments) {
          if (item.kind === "image") images.set(item.id, item.data);
        }
      }
    }
  }
  return images;
}

// Serialize writes so a quick remove/undo cannot delete the restored bytes.
let pending = Promise.resolve();
export function saveQueueImages(previous: Images, next: Images) {
  const added = [...next].filter(([id, data]) => data && data !== previous.get(id));
  const removed = [...previous.keys()].filter(id => !next.has(id));
  if (!added.length && !removed.length) return pending;
  pending = pending.catch(() => {}).then(() => withImages("readwrite", store => {
    for (const [id, data] of added) store.put(data, id);
    for (const id of removed) store.delete(id);
  }, DATABASE));
  return pending;
}

export async function loadQueueImages(images: Images) {
  if (images.size) {
    await withImages("readonly", store => {
      for (const id of images.keys()) {
        const request = store.get(id);
        request.onsuccess = () => {
          if (typeof request.result === "string") images.set(id, request.result);
        };
      }
    }, DATABASE);
  }
  return images;
}

export function hydrateQueueImages(state: QueueState, images: Images): QueueState {
  const hydrate = (items?: AttachmentItem[][]) => {
    if (!items?.some(missingQueueImage)) return;
    const queuedAttachments = items.map(row => row.map(item =>
      item.kind === "image" && !item.data ? { ...item, data: images.get(item.id) } : item));
    return { queuedAttachments, queuedImages: queuedAttachments.map(attachmentsToUserImages) };
  };
  const tabs = { ...state.tabs };
  const sideChats = { ...state.sideChats };
  for (const tab of Object.values(tabs)) {
    const restored = hydrate(tab.task?.queuedAttachments);
    if (restored) tabs[tab.id] = { ...tab, task: { ...tab.task, ...restored } };
    const panel = sideChats[tab.id];
    if (panel) sideChats[tab.id] = {
      ...panel,
      threads: panel.threads.map(t => ({ ...t, ...hydrate(t.queuedAttachments) })),
    };
  }
  return { tabs, sideChats };
}
