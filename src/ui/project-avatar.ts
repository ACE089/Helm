export type ProjectAvatar = { initial: string } | { image: string };

export const PROJECT_AVATAR_TONES = [
  "bg-indigo-500/15 text-indigo-600 [[data-theme=dark]_&]:text-indigo-300",
  "bg-teal-500/15 text-teal-700 [[data-theme=dark]_&]:text-teal-300",
  "bg-amber-500/15 text-amber-700 [[data-theme=dark]_&]:text-amber-300",
  "bg-rose-500/15 text-rose-600 [[data-theme=dark]_&]:text-rose-300",
  "bg-sky-500/15 text-sky-700 [[data-theme=dark]_&]:text-sky-300",
  "bg-violet-500/15 text-violet-600 [[data-theme=dark]_&]:text-violet-300",
] as const;

export function projectAvatarTone(cwd: string): string {
  const index = [...cwd].reduce((sum, c) => (sum * 31 + c.codePointAt(0)!) % PROJECT_AVATAR_TONES.length, 0);
  return PROJECT_AVATAR_TONES[index];
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function firstCharacter(text: string): string {
  return segmenter.segment(text.trim())[Symbol.iterator]().next().value?.segment ?? "";
}

export function projectInitial(name: string) {
  return firstCharacter(firstCharacter(name).toUpperCase()) || "?";
}

export async function avatarImage(file: File): Promise<ProjectAvatar> {
  if (!["image/png", "image/jpeg", "image/webp"].includes(file.type) || file.size > 10 * 1024 * 1024) {
    throw new Error("Unsupported image");
  }
  const bitmap = await createImageBitmap(file);
  try {
    const size = Math.min(bitmap.width, bitmap.height);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 96;
    const ctx = canvas.getContext("2d");
    if (!ctx || !size) throw new Error("Invalid image");
    ctx.drawImage(bitmap, (bitmap.width - size) / 2, (bitmap.height - size) / 2, size, size, 0, 0, 96, 96);
    return { image: canvas.toDataURL("image/png") };
  } finally {
    bitmap.close();
  }
}

// Store only the thumbnail or character, separately from frequently written workspace metadata.
async function withAvatars<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("helm-project-avatars", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("avatars");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction("avatars", mode);
      const request = run(tx.objectStore("avatars"));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export async function loadProjectAvatar(cwd: string): Promise<ProjectAvatar | null> {
  const value = await withAvatars("readonly", store => store.get(cwd));
  if (typeof value?.image === "string" && value.image.startsWith("data:image/png;base64,")) return { image: value.image };
  if (typeof value?.initial === "string") return { initial: firstCharacter(value.initial) };
  return null;
}

export async function saveProjectAvatar(cwd: string, avatar: ProjectAvatar | null) {
  if (avatar) await withAvatars("readwrite", store => store.put(avatar, cwd));
  else await withAvatars("readwrite", store => store.delete(cwd));
}
