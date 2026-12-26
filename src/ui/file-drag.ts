import type { DragEvent as ReactDragEvent } from "react";

// Some WebViews expose a DOMStringList instead of an array, or only populate
// files at drop time. Text selections and internal list drags must pass through.
export function hasFileDragPayload(transfer: { types?: ArrayLike<string>; files?: { length: number } } | null) {
  return !!transfer?.files?.length || Array.from(transfer?.types ?? []).includes("Files");
}

export function fileDropHandler(attach: (files: FileList) => void) {
  return (event: ReactDragEvent<HTMLElement>) => {
    if (!hasFileDragPayload(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer.files.length) attach(event.dataTransfer.files);
  };
}

// Track the drag once per window. A nested editor can consume the drop without
// leaving the surrounding composer highlighted or attaching the file twice.
export function bindFileDrag(onTarget: (target: EventTarget | null) => boolean) {
  let depth = 0;
  const reset = () => {
    if (depth) onTarget(null);
    depth = 0;
  };
  const over = (event: DragEvent) => {
    if (!hasFileDragPayload(event.dataTransfer)) return;
    event.preventDefault();
    depth = event.type === "dragenter" ? depth + 1 : Math.max(1, depth);
    const accepts = onTarget(event.target);
    if (event.dataTransfer) event.dataTransfer.dropEffect = accepts ? "copy" : "none";
  };
  const leave = () => {
    // WebKit can clear the data transfer before the last dragleave.
    if (depth > 1) depth--;
    else reset();
  };
  const drop = (event: DragEvent) => {
    if (hasFileDragPayload(event.dataTransfer)) event.preventDefault();
    reset();
  };
  const keydown = (event: KeyboardEvent) => {
    if (event.key === "Escape") reset();
  };
  const controller = new AbortController();
  const options = { signal: controller.signal, capture: true };
  window.addEventListener("dragenter", over, options);
  window.addEventListener("dragover", over, options);
  window.addEventListener("dragleave", leave, options);
  window.addEventListener("drop", drop, options);
  window.addEventListener("dragend", reset, options);
  window.addEventListener("blur", reset, { signal: controller.signal });
  window.addEventListener("keydown", keydown, options);
  document.addEventListener("visibilitychange", reset, options);
  return () => controller.abort();
}
