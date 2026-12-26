import { bridge } from "../bridge";
import type { Bridge } from "../bridge/types";
import {
  attachmentDisplayLabel,
  inferAttachmentKind,
  type AttachmentItem,
} from "../chat/composer-model";
import { msg } from "../locale";
import { isImageFile, readImageAttachment } from "./image-files";
import type { MediaPreviewItem } from "./MediaPreview";

export const QUEUED_EDIT_DROP_EVENT = "helm:queued-edit-drop";
export const QUEUED_EDIT_DRAG_EVENT = "helm:queued-edit-drag";

let activeQueuedDragTarget: HTMLElement | null = null;

/** Dispatch native dropped file paths directly to the active queued-message editor element. */
export function dispatchQueuedEditDrop(target: HTMLElement, paths: string[]): void {
  if (paths.length === 0) return;
  target.dispatchEvent(
    new CustomEvent<{ paths: string[] }>(QUEUED_EDIT_DROP_EVENT, {
      detail: { paths },
    }),
  );
}

/** Update which queued-message editor element (if any) currently has a native file drag hovering over it. */
export function dispatchQueuedEditDragState(target: HTMLElement | null): void {
  if (activeQueuedDragTarget === target) return;
  if (activeQueuedDragTarget) {
    activeQueuedDragTarget.dispatchEvent(
      new CustomEvent<{ dragging: boolean }>(QUEUED_EDIT_DRAG_EVENT, {
        detail: { dragging: false },
      }),
    );
  }
  activeQueuedDragTarget = target;
  if (target) {
    target.dispatchEvent(
      new CustomEvent<{ dragging: boolean }>(QUEUED_EDIT_DRAG_EVENT, {
        detail: { dragging: true },
      }),
    );
  }
}

/** Release a stale active drag target reference when an editor unmounts or exits edit mode. */
export function clearQueuedEditDragTarget(target: HTMLElement | null): void {
  if (target && activeQueuedDragTarget === target) {
    activeQueuedDragTarget = null;
  }
}

export function buildQueuedMediaPreviewItems(
  attachments: readonly AttachmentItem[],
): MediaPreviewItem[] {
  return attachments
    .filter(
      (att) =>
        (att.kind === "image" && Boolean(att.data && att.mediaType)) ||
        att.kind === "video",
    )
    .map((att) => ({
      id: att.id,
      kind: att.kind === "video" ? ("video" as const) : ("image" as const),
      label: attachmentDisplayLabel(att),
      name: att.name,
      path: att.path,
      size: att.size,
      index: att.index,
      mediaType: att.mediaType,
      data: att.data,
      previewUrl: att.previewUrl,
    }));
}

export async function attachQueuedFiles({
  files,
  supportsImages,
  supportsFiles,
  onAdd,
  onToast,
  inspectFile = (path) => bridge.inspectFile(path),
  readImageFile = (path) => bridge.readImageFile(path),
  registerMediaFile,
  readAttachment = readImageAttachment,
}: {
  files: Iterable<string | File>;
  supportsImages: boolean;
  supportsFiles: boolean;
  onAdd: (attachments: AttachmentItem[]) => void;
  onToast: (text: string, level?: "info" | "warn" | "error") => void;
  inspectFile?: Bridge["inspectFile"];
  readImageFile?: Bridge["readImageFile"];
  registerMediaFile?: Bridge["registerMediaFile"];
  readAttachment?: typeof readImageAttachment;
}): Promise<void> {
  const inputs = Array.from(files);
  if (inputs.length === 0) return;
  if (!supportsFiles && !supportsImages) {
    onToast(msg("此运行环境不支持附件"), "warn");
    return;
  }

  const attachments: AttachmentItem[] = [];
  let warning: string | undefined;
  let failure: string | undefined;

  for (const input of inputs) {
    const file = typeof input === "string" ? undefined : input;
    const path = typeof input === "string" ? input : (input as File & { path?: string }).path;
    if (!path && !file) continue;
    const name = file?.name || path?.split(/[\\/]/).pop() || msg("附件");

    try {
      const meta = path
        ? await inspectFile(path).catch((error: unknown) => {
            if (/\.(png|jpe?g|gif|webp)$/i.test(path)) return undefined;
            throw error;
          })
        : undefined;
      const isImage = meta?.isImage ?? (path ? true : Boolean(file && isImageFile(file)));
      if (isImage && !supportsImages) {
        warning ??= msg("此运行环境不支持图片");
        continue;
      }
      if (!isImage && !supportsFiles) {
        warning ??= msg("此运行环境不支持文件引用");
        continue;
      }

      if (isImage && !path && file) {
        const image = await readAttachment(file).catch(() => undefined);
        if (image?.data && image.mediaType) attachments.push(image);
        else failure ??= msg("无法读取图片：{name}", { name });
        continue;
      }

      const image = isImage && path ? await readImageFile(path) : undefined;
      if (image && !image.data) {
        failure ??= msg("无法读取图片：{name}", { name });
        continue;
      }

      const rawKind = meta?.fileKind ?? (file ? inferAttachmentKind(file.name, file.type) : "file");
      const kind = image ? "image" : rawKind === "image" ? "file" : rawKind;
      let mediaType = image?.mediaType || meta?.mediaType || file?.type || (image ? "image/png" : undefined);
      let size = meta?.size ?? file?.size;
      let previewUrl: string | undefined;

      if (kind === "video") {
        const registerMedia = registerMediaFile ?? bridge?.registerMediaFile;
        if (path && registerMedia) {
          try {
            const media = await registerMedia(path);
            previewUrl = media.url;
            mediaType = media.mediaType;
            if (!size && media.size > 0) size = media.size;
          } catch {
            // keep path-based video attachment when local media cannot be registered
          }
        } else if (!path && file && typeof URL.createObjectURL === "function") {
          previewUrl = URL.createObjectURL(file);
        }
      }

      attachments.push({
        id: `att-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
        kind,
        index: 1,
        name: image?.name || meta?.name || name,
        path: meta?.path ?? path,
        size,
        mediaType,
        data: image?.data,
        ...(previewUrl ? { previewUrl } : {}),
      });
    } catch (error: unknown) {
      const message = error && typeof error === "object" && "message" in error ? error.message : error;
      failure ??= msg("无法添加附件：{message}", { message: String(message) });
    }
  }

  if (attachments.length > 0) onAdd(attachments);
  if (failure) onToast(failure, "error");
  else if (warning) onToast(warning, "warn");
}
