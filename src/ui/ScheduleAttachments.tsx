import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type RefObject } from "react";
import { bridge } from "../bridge";
import { attachmentDisplayLabel, normalizeAttachments, type AttachmentItem } from "../chat/composer-model";
import { hasCapability, type HarnessId } from "../harness";
import { msg } from "../locale";
import { readAttachments } from "../schedule-images";
import { fileDropHandler } from "./file-drag";
import { IconFile, IconPaperclip, IconX } from "./Icons";
import { extractClipboardAttachmentFiles } from "./image-files";
import { attachQueuedFiles, clearQueuedEditDragTarget, QUEUED_EDIT_DROP_EVENT } from "./queued-attachments";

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
) {
  const [pending, setPending] = useState(0);
  const [error, setError] = useState("");
  // A Router draft has no recipient until the user reviews the proposal.
  const supportsFiles = !harness || hasCapability(harness, "chat.files");
  const supportsImages = !harness || hasCapability(harness, "chat.images");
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
    const element = target.current!;
    const drop = (event: Event) => void attach((event as CustomEvent<{ paths: string[] }>).detail.paths);
    element.addEventListener(QUEUED_EDIT_DROP_EVENT, drop);
    return () => {
      element.removeEventListener(QUEUED_EDIT_DROP_EVENT, drop);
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
  const upload = harness ? msg("上传文件或图片") : msg("为定时消息添加附件");
  return {
    pending: pending > 0, error,
    onPaste: (event: ClipboardEvent) => {
      const files = extractClipboardAttachmentFiles(event.clipboardData);
      if (!files.length) return;
      event.preventDefault();
      event.stopPropagation();
      void attach(files);
    },
    onDrop: fileDropHandler(files => void attach(files)),
    picker: (supportsFiles || supportsImages) && (
      <>
        <input ref={fileInput} type="file" multiple hidden accept={supportsFiles ? undefined : "image/*"}
          onChange={event => {
            if (event.target.files?.length) void attach(event.target.files);
            event.target.value = "";
          }} />
        <button type="button" aria-label={upload} title={upload} onClick={() => void pick()}
          className="rounded-md p-1.5 text-muted transition-colors hover:bg-hover hover:text-ink">
          <IconPaperclip size={15} />
        </button>
      </>
    ),
    strip: !!items.length && (
      <div className="flex max-h-32 flex-wrap items-center gap-2 overflow-y-auto p-1.5">
        {items.map(item => (
          <div key={item.id} title={item.path || item.name} className="group relative flex min-w-0 max-w-full items-center gap-1 rounded-lg bg-hover">
            {item.kind === "image" && item.data ? (
              <img src={`data:${item.mediaType};base64,${item.data}`} alt={attachmentDisplayLabel(item)}
                className="size-12 rounded-lg object-cover" />
            ) : (
              <><IconFile size={14} className="ml-2" /><span className="truncate py-1 pr-6 text-ui-sm">{item.name}</span></>
            )}
            <button type="button" aria-label={msg("移除附件")}
              className="absolute -right-1 -top-1 flex size-5 items-center justify-center rounded-full text-muted transition-colors group-hover:bg-surface hover:text-ink focus:bg-surface"
              onClick={() => { setItems(prev => prev.filter(a => a.id !== item.id)); setError(""); }}>
              <IconX size={12} />
            </button>
          </div>
        ))}
      </div>
    ),
  };
}
