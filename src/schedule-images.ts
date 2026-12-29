import type { AttachmentItem } from "./chat/composer-model";
import { msg } from "./locale";

// Keep image bytes out of localStorage. A new immutable key per save lets the
// scheduler continue using the previous plan until its replacement is durable.
export async function withImages(mode: IDBTransactionMode, run: (store: IDBObjectStore) => void, database = "helm-schedule-images") {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(database, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("images");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction("images", mode);
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
      try {
        run(transaction.objectStore("images"));
      } catch (error) {
        transaction.abort();
        reject(error);
      }
    });
  } finally {
    db.close();
  }
}

export async function storeAttachments(items: AttachmentItem[]): Promise<AttachmentItem[]> {
  const metadata = items.map(({ data, previewUrl, ...item }) =>
    item.kind === "image" ? { ...item, id: crypto.randomUUID() } : item);
  if (items.some(item => item.kind === "image")) {
    await withImages("readwrite", store => {
      items.forEach((item, index) => {
        if (item.kind !== "image") return;
        if (!item.data) throw new Error(msg("无法读取图片：{name}", { name: item.name }));
        store.add(item.data, metadata[index].id);
      });
    });
  }
  return metadata;
}

export async function readAttachments(items: AttachmentItem[]): Promise<AttachmentItem[]> {
  const result = items.map(item => ({ ...item }));
  if (!items.some(item => item.kind === "image")) return result;
  await withImages("readonly", store => {
    for (const item of result) {
      if (item.kind !== "image") continue;
      const request = store.get(item.id);
      request.onsuccess = () => { item.data = typeof request.result === "string" ? request.result : undefined; };
    }
  });
  // The editor can still recover the remaining images. Delivery validates
  // every item again before starting a chat.
  return result;
}

export async function removeImages(items?: AttachmentItem[]) {
  const images = items?.filter(item => item.kind === "image");
  if (!images?.length) return;
  await withImages("readwrite", store => {
    for (const item of images) store.delete(item.id);
  });
}
