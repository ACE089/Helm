import { afterEach, describe, expect, it, vi } from "vitest";
import type { FileMeta } from "../bridge/types";
import type { AttachmentItem } from "../chat/composer-model";
import { extractClipboardAttachmentFiles } from "./image-files";
import {
  QUEUED_EDIT_DRAG_EVENT,
  QUEUED_EDIT_DROP_EVENT,
  attachQueuedFiles,
  buildQueuedMediaPreviewItems,
  clearQueuedEditDragTarget,
  dispatchQueuedEditDragState,
  dispatchQueuedEditDrop,
} from "./queued-attachments";

function makeMeta(path: string): FileMeta {
  const name = path.split("/").pop()!;
  if (path.endsWith(".png")) {
    return { path, name, size: 128, isImage: true, fileKind: "image", mediaType: "image/png" };
  }
  if (path.endsWith(".svg")) {
    return { path, name, size: 64, isImage: false, fileKind: "image", mediaType: null };
  }
  if (path.endsWith(".mp4")) {
    return { path, name, size: 4096, isImage: false, fileKind: "video", mediaType: "video/mp4" };
  }
  return { path, name, size: 256, isImage: false, fileKind: "code", mediaType: null };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("queued message attachment loader", () => {
  it("loads mixed native paths and browser files including images, videos, and files", async () => {
    const nativePng = "/path/to/workspace/shot.png";
    const nativeCode = "/path/to/workspace/index.ts";
    const nativeVideo = "/path/to/workspace/demo.mp4";
    const nativeSvg = "/path/to/workspace/logo.svg";
    const browserImg = new File(["img"], "paste.png", { type: "image/png" });
    const browserDoc = new File(["doc"], "notes.md", { type: "text/markdown" });

    const onAdd = vi.fn();
    const onToast = vi.fn();
    const readImageFile = vi.fn(async () => ({ name: "shot.png", mediaType: "image/png", data: "PNGDATA=" }));
    const registerMediaFile = vi.fn(async () => ({
      url: "media://video/1",
      name: "demo.mp4",
      mediaType: "video/mp4",
      size: 4096,
    }));

    await attachQueuedFiles({
      files: [nativePng, nativeCode, nativeVideo, nativeSvg, browserImg, browserDoc],
      supportsImages: true,
      supportsFiles: true,
      onAdd,
      onToast,
      inspectFile: async (path) => makeMeta(path),
      readImageFile,
      registerMediaFile,
      readAttachment: async (file) => ({
        id: "clip-1",
        kind: "image",
        index: 1,
        name: file.name,
        size: file.size,
        mediaType: "image/png",
        data: "CLIPDATA=",
      }),
    });

    expect(onAdd).toHaveBeenCalledTimes(1);
    expect(onAdd.mock.calls[0][0]).toMatchObject([
      { kind: "image", name: "shot.png", path: nativePng, data: "PNGDATA=" },
      { kind: "code", name: "index.ts", path: nativeCode, data: undefined },
      {
        kind: "video",
        name: "demo.mp4",
        path: nativeVideo,
        mediaType: "video/mp4",
        previewUrl: "media://video/1",
      },
      { kind: "file", name: "logo.svg", path: nativeSvg, data: undefined },
      { kind: "image", name: "paste.png", data: "CLIPDATA=" },
      { kind: "doc", name: "notes.md", size: 3, data: undefined },
    ]);
    expect(onToast).not.toHaveBeenCalled();
  });

  it("filters unsupported attachment types based on runtime capabilities", async () => {
    const onAdd = vi.fn();
    const onToast = vi.fn();

    await attachQueuedFiles({
      files: ["/path/to/workspace/shot.png", "/path/to/workspace/app.ts"],
      supportsImages: false,
      supportsFiles: true,
      onAdd,
      onToast,
      inspectFile: async (path) => makeMeta(path),
      readImageFile: vi.fn(),
    });
    expect(onAdd).toHaveBeenCalledWith([
      expect.objectContaining({ kind: "code", name: "app.ts", path: "/path/to/workspace/app.ts" }),
    ]);
    expect(onToast).toHaveBeenCalledWith("此运行环境不支持图片", "warn");

    onAdd.mockClear();
    onToast.mockClear();

    await attachQueuedFiles({
      files: ["/path/to/workspace/shot.png", "/path/to/workspace/app.ts"],
      supportsImages: true,
      supportsFiles: false,
      onAdd,
      onToast,
      inspectFile: async (path) => makeMeta(path),
      readImageFile: async () => ({ name: "shot.png", mediaType: "image/png", data: "AAA=" }),
    });
    expect(onAdd).toHaveBeenCalledWith([
      expect.objectContaining({ kind: "image", name: "shot.png", data: "AAA=" }),
    ]);
    expect(onToast).toHaveBeenCalledWith("此运行环境不支持文件引用", "warn");

    onAdd.mockClear();
    onToast.mockClear();

    await attachQueuedFiles({
      files: ["/path/to/workspace/app.ts"],
      supportsImages: false,
      supportsFiles: false,
      onAdd,
      onToast,
    });
    expect(onAdd).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith("此运行环境不支持附件", "warn");
  });

  it("retains readable attachments when another path fails inspection", async () => {
    const onAdd = vi.fn();
    const onToast = vi.fn();

    await attachQueuedFiles({
      files: ["/path/to/workspace/photo.webp", "/path/to/workspace/missing.txt"],
      supportsImages: true,
      supportsFiles: true,
      onAdd,
      onToast,
      inspectFile: async () => {
        throw new Error("file not found");
      },
      readImageFile: async () => ({ name: "photo.webp", mediaType: "image/webp", data: "WEBP=" }),
    });

    expect(onAdd).toHaveBeenCalledWith([
      expect.objectContaining({ kind: "image", name: "photo.webp", mediaType: "image/webp", data: "WEBP=" }),
    ]);
    expect(onToast).toHaveBeenCalledWith("无法添加附件：file not found", "error");
  });

  it("extracts clipboard images and native-path files while skipping pathless non-images", () => {
    const imgFile = new File(["img"], "clip.png", { type: "image/png" });
    const nativeDoc = Object.assign(new File(["doc"], "spec.pdf", { type: "application/pdf" }), {
      path: "/path/to/workspace/spec.pdf",
    });
    const pathlessTxt = new File(["txt"], "note.txt", { type: "text/plain" });

    expect(
      extractClipboardAttachmentFiles({
        files: [pathlessTxt, imgFile, nativeDoc] as unknown as FileList,
        items: [] as unknown as DataTransferItemList,
      } as DataTransfer),
    ).toEqual([imgFile, nativeDoc]);
  });

  it("builds media preview items for hydrated images and videos only", () => {
    const items: AttachmentItem[] = [
      { id: "i1", kind: "image", index: 1, name: "a.png", mediaType: "image/png", data: "AAA=" },
      { id: "i2", kind: "image", index: 2, name: "b.png", path: "/path/to/b.png" },
      { id: "v1", kind: "video", index: 1, name: "demo.mp4", path: "/path/to/demo.mp4", previewUrl: "media://1" },
      { id: "f1", kind: "doc", index: 1, name: "spec.pdf", path: "/path/to/spec.pdf" },
    ];
    expect(buildQueuedMediaPreviewItems(items)).toMatchObject([
      { id: "i1", kind: "image", label: "图片 1", data: "AAA=" },
      { id: "v1", kind: "video", label: "视频 1", previewUrl: "media://1" },
    ]);
  });

  it("dispatches native drag-state and drop events cleanly to the active queued editor target", () => {
    const first = new EventTarget() as HTMLElement;
    const second = new EventTarget() as HTMLElement;
    const firstEvents: string[] = [];
    const secondEvents: string[] = [];

    first.addEventListener(QUEUED_EDIT_DRAG_EVENT, (e) => {
      firstEvents.push(`drag:${(e as CustomEvent<{ dragging: boolean }>).detail.dragging}`);
    });
    first.addEventListener(QUEUED_EDIT_DROP_EVENT, (e) => {
      firstEvents.push(`drop:${(e as CustomEvent<{ paths: string[] }>).detail.paths.join(",")}`);
    });
    second.addEventListener(QUEUED_EDIT_DRAG_EVENT, (e) => {
      secondEvents.push(`drag:${(e as CustomEvent<{ dragging: boolean }>).detail.dragging}`);
    });

    dispatchQueuedEditDragState(first);
    dispatchQueuedEditDragState(first); // deduplicated
    dispatchQueuedEditDrop(first, ["/path/to/a.png", "/path/to/b.ts"]);
    dispatchQueuedEditDragState(second);
    dispatchQueuedEditDragState(null);
    clearQueuedEditDragTarget(second);

    expect(firstEvents).toEqual([
      "drag:true",
      "drop:/path/to/a.png,/path/to/b.ts",
      "drag:false",
    ]);
    expect(secondEvents).toEqual(["drag:true", "drag:false"]);
  });
});
