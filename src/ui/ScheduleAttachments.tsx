import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type RefObject } from "react";
import { bridge } from "../bridge";
import { attachmentDisplayLabel, attachmentsToUserImages, normalizeAttachments, reindexAttachments, type AttachmentItem } from "../chat/composer-model";
import { hasCapability, type HarnessId } from "../harness";
import { msg } from "../locale";
import { readAttachments } from "../schedule-images";
import { fileDropHandler, hasFileDragPayload } from "./file-drag";
import { IconFile, IconPaperclip, IconX } from "./Icons";
import { UserImageLightbox } from "./MediaPreview";
import { extractClipboardAttachmentFiles } from "./image-files";
import {
  attachQueuedFiles,
  clearQueuedEditDragTarget,
  QUEUED_EDIT_DRAG_EVENT,
  QUEUED_EDIT_DROP_EVENT,
} from "./queued-attachments";

// The preview's browser file picker exposes names only. Match the mock
// workspace convention there, keeping native delivery strict about real paths.
export function scheduleFileReferences(items: AttachmentItem[]) {
  if (import.meta.env.DEV && typeof window !== "undefined" && !("__TAURI_INTERNALS__" in window)) {
    return items.map(item => item.kind === "image" || item.path ? item : { ...item, path: "/mock/files/" + item.name });
  }
  return items;
}

export function useScheduleAttachments(
  target: RefObject<HTMLElement | null>,
  items: AttachmentItem[],
  setItems: (change: (prev: AttachmentItem[]) => AttachmentItem[]) => void,
  harness?: HarnessId,
  imagesSupported?: boolean,
) {
  const [pending, setPending] = useState(0);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<number>();
  const [nativeDragging, setNativeDragging] = useState(false);
  const [webDragging, setWebDragging] = useState(false);
  const dragDepth = useRef(0);
  // The Router can stage files for a recipient chosen later.
  const supportsFiles = !harness || hasCapability(harness, "chat.files");
  const supportsImages = imagesSupported ?? (!harness || hasCapability(harness, "chat.images"));
  const acceptsDrop = supportsFiles || supportsImages;
  const fileInput = useRef<HTMLInputElement>(null);
  const [restore] = useState(() => items.some(item => item.kind === "image" && !item.data) ? items : undefined);
  useEffect(() => {
    if (!restore) return;
    let disposed = false;
    setPending(n => n + 1);
    void readAttachments(restore).then(loaded => {
      if (!disposed) setItems(prev => prev.map(item => loaded.find(a => a.id === item.id) ?? item));
    }).catch(() => {
      if (!disposed) setError(msg("无法读取定时消息的图片，请重新添加"));
    }).finally(() => setPending(n => n - 1));
    return () => { disposed = true; };
  }, [restore, setItems]);

  const attach = useCallback(async (files: Iterable<string | File>) => {
    setError("");
    setPending(n => n + 1);
    try {
      await attachQueuedFiles({
        files, supportsImages, supportsFiles,
        onAdd: added => setItems(prev => normalizeAttachments(prev, added)),
        onToast: text => setError(text),
      });
    } finally {
      setPending(n => n - 1);
    }
  }, [supportsImages, supportsFiles, setItems]);

  useEffect(() => {
    const element = target.current;
    if (!element) return;
    const drop = (event: Event) => {
      setNativeDragging(false);
      void attach((event as CustomEvent<{ paths: string[] }>).detail.paths);
    };
    const drag = (event: Event) => {
      setNativeDragging(Boolean((event as CustomEvent<{ dragging: boolean }>).detail?.dragging));
    };
    element.addEventListener(QUEUED_EDIT_DROP_EVENT, drop);
    element.addEventListener(QUEUED_EDIT_DRAG_EVENT, drag);
    return () => {
      element.removeEventListener(QUEUED_EDIT_DROP_EVENT, drop);
      element.removeEventListener(QUEUED_EDIT_DRAG_EVENT, drag);
      clearQueuedEditDragTarget(element);
    };
  }, [target, attach]);

  const pick = async () => {
    if (!("__TAURI_INTERNALS__" in window)) return fileInput.current?.click();
    try {
      const paths = await bridge.pickFiles();
      if (paths.length) await attach(paths);
    } catch (error) {
      setError(msg("无法添加附件：{message}", { message: String(error) }));
    }
  };
  const dropFiles = fileDropHandler(files => void attach(files));
  const upload = msg("上传文件或图片");
  const previewImages = attachmentsToUserImages(items);
  return {
    pending: pending > 0,
    error,
    dragging: acceptsDrop && (nativeDragging || webDragging),
    onPaste: (event: ClipboardEvent) => {
      const files = extractClipboardAttachmentFiles(event.clipboardData);
      if (!files.length) return;
      event.preventDefault();
      event.stopPropagation();
      void attach(files);
    },
    onDragEnter: (event: DragEvent<HTMLElement>) => {
      if (!acceptsDrop || !hasFileDragPayload(event.dataTransfer)) return;
      event.preventDefault();
      dragDepth.current += 1;
      setWebDragging(true);
    },
    onDragOver: (event: DragEvent<HTMLElement>) => {
      if (!acceptsDrop || !hasFileDragPayload(event.dataTransfer)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    },
    onDragLeave: (event: DragEvent<HTMLElement>) => {
      if (!acceptsDrop || dragDepth.current === 0) return;
      if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (dragDepth.current === 0) setWebDragging(false);
    },
    onDrop: (event: DragEvent<HTMLElement>) => {
      dragDepth.current = 0;
      setWebDragging(false);
      dropFiles(event);
    },
    picker: acceptsDrop && (
      <>
        <input ref={fileInput} type="file" multiple hidden accept={supportsFiles ? undefined : "image/*"}
          onChange={event => {
            if (event.target.files?.length) void attach(event.target.files);
            event.target.value = "";
          }} />
        <button type="button" aria-label={upload} title={upload} onClick={() => void pick()}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-muted transition-colors hover:bg-hover hover:text-ink">
          <IconPaperclip size={15} />
        </button>
      </>
    ),
    strip: !!items.length && (
      <div className="flex max-h-32 flex-wrap items-center gap-2 overflow-y-auto px-1.5 pb-1 pt-2">
        {items.map(item => (
          item.kind === "image" && item.data ? (
            <div key={item.id} title={item.path || item.name} className="group relative shrink-0">
              {harness ? (
                <img src={`data:${item.mediaType};base64,${item.data}`} alt={attachmentDisplayLabel(item)}
                  className="size-12 rounded-lg object-cover ring-1 ring-line" />
              ) : (
                <button type="button" className="block cursor-zoom-in rounded-lg focus-visible:outline-blue"
                  title={msg("点击查看大图")} onClick={() => {
                    const idx = previewImages.findIndex(img => img.id === item.id);
                    if (idx >= 0) setPreview(idx);
                  }}>
                  <img src={`data:${item.mediaType};base64,${item.data}`} alt={attachmentDisplayLabel(item)}
                    className="h-14 w-20 rounded-lg bg-hover object-contain ring-1 ring-line" />
                </button>
              )}
              <button type="button" aria-label={msg("移除附件")}
                className="absolute -right-1.5 -top-1.5 flex size-[18px] items-center justify-center rounded-full bg-surface text-muted shadow-sm ring-1 ring-line transition-colors hover:text-ink"
                onClick={() => { setItems(prev => reindexAttachments(prev.filter(a => a.id !== item.id))); setError(""); }}>
                <IconX size={11} />
              </button>
            </div>
          ) : (
            <div key={item.id} title={item.path || item.name}
              className="inline-flex min-w-0 max-w-[240px] items-center gap-1.5 rounded-lg bg-hover/85 py-1 pl-2 pr-1 text-ui-sm text-ink">
              <IconFile size={13} className="shrink-0 text-muted" />
              <span className="min-w-0 truncate">{item.name}</span>
              <button type="button" aria-label={msg("移除附件")}
                className="flex size-5 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-surface hover:text-ink"
                onClick={() => { setItems(prev => reindexAttachments(prev.filter(a => a.id !== item.id))); setError(""); }}>
                <IconX size={12} />
              </button>
            </div>
          )
        ))}
        {preview !== undefined && preview < previewImages.length && (
          <UserImageLightbox images={previewImages} index={preview}
            onChangeIndex={setPreview} onClose={() => setPreview(undefined)} />
        )}
      </div>
    ),
  };
}
