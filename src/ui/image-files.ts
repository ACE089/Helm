import type { AttachmentItem } from "../chat/composer-model";
import type { UserImage } from "../chat/types";
import { msg } from "../locale";

const IMAGE_MEDIA_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  ico: "image/x-icon",
};

function imageExt(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
}

function makeImageId(): string {
  return `img-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/** Whether a browser File represents an image by MIME type or filename extension. */
export function isImageFile(file: File): boolean {
  if (file.type.startsWith("image/")) return true;
  return imageExt(file.name) in IMAGE_MEDIA_BY_EXT;
}

/** Extract image File instances from clipboard paste data (supporting both files and items). */
export function extractClipboardImageFiles(data: DataTransfer | null | undefined): File[] {
  if (!data) return [];
  const fromFiles = Array.from(data.files ?? []).filter(isImageFile);
  if (fromFiles.length > 0) return fromFiles;
  const fromItems: File[] = [];
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file && isImageFile(file)) fromItems.push(file);
  }
  return fromItems;
}

function isAttachableClipboardFile(file: File): boolean {
  return isImageFile(file) || Boolean((file as File & { path?: string }).path);
}

/**
 * Extract clipboard File instances usable as attachments: any image File
 * (screenshots / copied images) or any File carrying a native filesystem path.
 */
export function extractClipboardAttachmentFiles(data: DataTransfer | null | undefined): File[] {
  if (!data) return [];
  const fromFiles = Array.from(data.files ?? []).filter(isAttachableClipboardFile);
  if (fromFiles.length > 0) return fromFiles;
  const fromItems: File[] = [];
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file && isAttachableClipboardFile(file)) fromItems.push(file);
  }
  return fromItems;
}

function readDataUrlImage(
  file: File,
): Promise<{ id: string; name: string; size: number; mediaType: string; data: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result);
      const comma = url.indexOf(",");
      const header = comma >= 0 ? url.slice(0, comma) : "";
      const data = comma >= 0 ? url.slice(comma + 1) : "";
      const semi = header.indexOf(";");
      const rawMime = semi > 5 ? header.slice(5, semi) : "";
      const inferred = file.type || IMAGE_MEDIA_BY_EXT[imageExt(file.name)] || "image/png";
      const mediaType = rawMime && rawMime !== "application/octet-stream" ? rawMime : inferred;
      resolve({
        id: makeImageId(),
        name: file.name || msg("图片"),
        size: file.size,
        mediaType,
        data,
      });
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

/** Read a browser image File into a Composer AttachmentItem. */
export async function readImageAttachment(file: File): Promise<AttachmentItem> {
  const img = await readDataUrlImage(file);
  return {
    id: img.id,
    kind: "image",
    index: 1,
    name: img.name,
    size: img.size,
    mediaType: img.mediaType,
    data: img.data,
  };
}

/** Read browser image File objects into UserImage payloads for queued follow-ups. */
export async function readUserImagesFromFiles(files: Iterable<File>): Promise<UserImage[]> {
  const images: UserImage[] = [];
  for (const file of files) {
    if (!isImageFile(file)) continue;
    try {
      const img = await readDataUrlImage(file);
      if (img.data) {
        images.push({ id: img.id, mediaType: img.mediaType, data: img.data });
      }
    } catch {
      // ignore unreadable browser file
    }
  }
  return images;
}
