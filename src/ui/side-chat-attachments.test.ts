import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FileMeta, PluginInfo } from "../bridge/types";
import type { AttachmentItem } from "../chat/composer-model";
import { isAcp, registerPlugins, type HarnessId } from "../harness";
import { rejectsSideChatImages, useApp } from "../app-store";
import { createChatState } from "../chat/reducer";
import { extractClipboardImageFiles } from "./image-files";
import {
  attachSideChatFiles,
  buildSideChatDraftMediaItems,
  hasSideChatSendContent,
} from "./side-chat-attachments";
import { buildSideChatMediaItems, SideChatUserItem } from "./SideChatPane";

function imageTab(harness: HarnessId, supportsImages?: boolean) {
  return { ...useApp.getState().welcomeTab, harness, chat: createChatState({
    harness,
    ...(supportsImages !== undefined ? { acp: { configOptions: [], commands: [], supportsImages } } : {}),
  }) };
}

function makeImageAttachment(overrides: Partial<AttachmentItem> = {}): AttachmentItem {
  return {
    id: "img-1",
    kind: "image",
    index: 1,
    name: "shot.png",
    path: "/path/to/workspace/shot.png",
    size: 1024,
    mediaType: "image/png",
    data: "iVBORw0KGgo=",
    ...overrides,
  };
}

function makePlugin(id: `plugin.${string}`, capabilities: string[]): PluginInfo {
  return {
    id,
    name: id,
    version: "1.0.0",
    apiVersion: "1",
    source: "user",
    root: "/path/to/plugin",
    enabled: true,
    status: "ready",
    message: "",
    capabilities,
    settings: [],
    values: {},
  };
}

afterEach(() => {
  registerPlugins([]);
  vi.restoreAllMocks();
});

describe("side chat runtime image capabilities", () => {
  it.each(["claude", "codex", "antigravity", "pi", "opencode", "kimi"] as const)(
    "allows %s images unless its runtime reports no support",
    harness => {
      expect(rejectsSideChatImages(imageTab(harness))).toBe(false);
      expect(rejectsSideChatImages(imageTab(harness, true))).toBe(false);
      if (isAcp(harness)) {
        expect(rejectsSideChatImages(imageTab(harness, false))).toBe(true);
        expect(rejectsSideChatImages(imageTab(harness, true), {
          chat: createChatState({ acp: { configOptions: [], commands: [], supportsImages: false } }),
        })).toBe(true);
      }
    },
  );

  it("enforces plugin chat.images capability declarations", () => {
    registerPlugins([
      makePlugin("plugin.with-img", ["session.resume", "session.fork", "chat.side", "chat.images"]),
      makePlugin("plugin.no-img", ["session.resume", "session.fork", "chat.side"]),
    ]);
    expect(rejectsSideChatImages(imageTab("plugin.with-img", true))).toBe(false);
    expect(rejectsSideChatImages(imageTab("plugin.with-img", false))).toBe(true);
    expect(rejectsSideChatImages(imageTab("plugin.no-img", true))).toBe(true);
    expect(rejectsSideChatImages(imageTab("plugin.no-img"))).toBe(true);
  });
});

function inspectAttachment(path: string): FileMeta {
  const isImage = path.endsWith(".png");
  const isVector = path.endsWith(".svg");
  const isVideo = path.endsWith(".mp4");
  return {
    path,
    name: path.split("/").pop()!,
    size: 128,
    isImage,
    fileKind: isImage || isVector ? "image" : isVideo ? "video" : "code",
    mediaType: isImage ? "image/png" : isVector ? "image/svg+xml" : isVideo ? "video/mp4" : null,
  };
}

describe("side chat attachment reading and capability guards", () => {
  it("adds native paths and browser files in order, reads images, and registers video previews", async () => {
    const nativeFile = Object.assign(new File(["x"], "native.png", { type: "image/png" }), {
      path: "/path/to/workspace/native.png",
    });
    const browserImg = new File(["y"], "clip.png", { type: "image/png" });
    const browserTxt = new File(["z"], "readme.txt", { type: "text/plain" });
    const browserCode = new File(["c"], "helper.ts", { type: "text/plain" });
    const browserVideo = new File(["v"], "browser.mp4", { type: "video/mp4" });
    const sourcePath = "/path/to/workspace/notes.ts";
    const vectorPath = "/path/to/workspace/diagram.svg";
    const videoPath = "/path/to/workspace/demo.mp4";
    const onAdd = vi.fn();
    const onToast = vi.fn();
    const readImageFile = vi.fn(async () => ({ name: "native.png", mediaType: "image/png", data: "NATIVE=" }));
    const registerMediaFile = vi.fn(async () => ({
      id: "m1",
      url: "helm-media://demo.mp4",
      mediaType: "video/mp4",
      size: 2048,
      name: "demo.mp4",
    }));
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:browser-video");

    await attachSideChatFiles({
      files: [nativeFile, sourcePath, browserImg, browserTxt, browserCode, vectorPath, videoPath, browserVideo],
      supportsImages: true,
      supportsFiles: true,
      onAdd,
      onToast,
      inspectFile: async (path) => inspectAttachment(path),
      readImageFile,
      registerMediaFile,
      readAttachment: async (file) => makeImageAttachment({ id: "clip-1", name: file.name, data: "CLIP=" }),
    });

    expect(onAdd).toHaveBeenCalledTimes(1);
    expect(onAdd.mock.calls[0][0]).toMatchObject([
      { kind: "image", path: nativeFile.path, size: 128, data: "NATIVE=" },
      { kind: "code", name: "notes.ts", path: sourcePath, data: undefined },
      { kind: "image", name: "clip.png", data: "CLIP=" },
      { kind: "doc", name: "readme.txt", size: 1 },
      { kind: "code", name: "helper.ts", size: 1 },
      { kind: "file", name: "diagram.svg", path: vectorPath, data: undefined },
      { kind: "video", name: "demo.mp4", path: videoPath, previewUrl: "helm-media://demo.mp4" },
      { kind: "video", name: "browser.mp4", previewUrl: "blob:browser-video" },
    ]);
    expect(readImageFile.mock.calls).toEqual([[nativeFile.path]]);
    expect(registerMediaFile.mock.calls).toEqual([[videoPath]]);
    expect(createObjectURL).toHaveBeenCalledWith(browserVideo);
    expect(onToast).not.toHaveBeenCalled();
  });

  it("keeps native video path attachment even when local media registration fails", async () => {
    const videoPath = "/path/to/workspace/fallback.mp4";
    const onAdd = vi.fn();
    const onToast = vi.fn();
    await attachSideChatFiles({
      files: [videoPath],
      supportsImages: true,
      supportsFiles: true,
      onAdd,
      onToast,
      inspectFile: async (path) => inspectAttachment(path),
      registerMediaFile: async () => { throw new Error("media preview unavailable"); },
    });

    expect(onAdd).toHaveBeenCalledWith([
      expect.objectContaining({ kind: "video", name: "fallback.mp4", path: videoPath }),
    ]);
    expect(onAdd.mock.calls[0][0][0].previewUrl).toBeUndefined();
    expect(onToast).not.toHaveBeenCalled();
  });

  it.each([true, false])("filters unsupported attachment types individually (supportsImages=%s)", async (supportsImages) => {
    const imagePath = "/path/to/workspace/shot.png";
    const filePath = "/path/to/workspace/demo.ts";
    const onAdd = vi.fn();
    const onToast = vi.fn();
    const readImageFile = vi.fn(async () => ({ name: "shot.png", mediaType: "image/png", data: "AAA=" }));

    await attachSideChatFiles({
      files: [imagePath, filePath],
      supportsImages,
      supportsFiles: !supportsImages,
      onAdd,
      onToast,
      inspectFile: async (path) => inspectAttachment(path),
      readImageFile,
    });

    expect(onAdd).toHaveBeenCalledWith([
      expect.objectContaining({ path: supportsImages ? imagePath : filePath }),
    ]);
    expect(readImageFile).toHaveBeenCalledTimes(supportsImages ? 1 : 0);
    expect(onToast).toHaveBeenCalledWith(
      supportsImages ? "此运行环境不支持文件引用" : "此运行环境不支持图片",
      "warn",
    );
  });

  it("keeps successful attachments when a file cannot be inspected", async () => {
    const onAdd = vi.fn();
    const onToast = vi.fn();
    await attachSideChatFiles({
      files: ["/path/to/workspace/shot.webp", "/path/to/workspace/unreadable.txt"],
      supportsImages: true,
      supportsFiles: true,
      onAdd,
      onToast,
      inspectFile: async () => { throw new Error("stat unavailable"); },
      readImageFile: async () => ({ name: "shot.webp", mediaType: "image/webp", data: "BBB=" }),
    });
    expect(onAdd).toHaveBeenCalledWith([
      expect.objectContaining({ name: "shot.webp", mediaType: "image/webp", data: "BBB=" }),
    ]);
    expect(onToast).toHaveBeenCalledWith("无法添加附件：stat unavailable", "error");
  });

  it("reports unreadable clipboard images by filename", async () => {
    const onAdd = vi.fn();
    const onToast = vi.fn();
    await attachSideChatFiles({
      files: [new File(["x"], "clip.png", { type: "image/png" })],
      supportsImages: true,
      supportsFiles: true,
      onAdd,
      onToast,
      readAttachment: async () => { throw new Error("decode failed"); },
    });
    expect(onAdd).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith("无法读取图片：clip.png", "error");
  });

  it("extracts clipboard images from both files and items for paste", () => {
    const imgFile = new File(["img"], "pasted.png", { type: "image/png" });
    const txtFile = new File(["txt"], "note.txt", { type: "text/plain" });
    expect(
      extractClipboardImageFiles({
        files: [txtFile, imgFile] as unknown as FileList,
        items: [] as unknown as DataTransferItemList,
      } as DataTransfer),
    ).toEqual([imgFile]);

    expect(
      extractClipboardImageFiles({
        files: [] as unknown as FileList,
        items: [
          { kind: "file", getAsFile: () => txtFile },
          { kind: "file", getAsFile: () => imgFile },
        ] as unknown as DataTransferItemList,
      } as DataTransfer),
    ).toEqual([imgFile]);
  });
});

describe("side chat send gating, preview items, and attachment-only rendering", () => {
  it("allows attachments-only send and blocks completely empty drafts", () => {
    expect(hasSideChatSendContent("", 0, 0)).toBe(false);
    expect(hasSideChatSendContent("   \n ", 0, 0)).toBe(false);
    expect(hasSideChatSendContent("", 0, 1)).toBe(true);
    expect(hasSideChatSendContent("   ", 0, 2)).toBe(true);
    expect(hasSideChatSendContent("", 1, 0)).toBe(true);
    expect(hasSideChatSendContent("hello", 0, 0)).toBe(true);
  });

  it("builds draft preview items for MediaLightbox with image and video metadata preserved", () => {
    const img = makeImageAttachment({ id: "att-1", index: 2, name: "diagram.png", size: 4096 });
    const incomplete = makeImageAttachment({ id: "att-2", data: undefined });
    const video: AttachmentItem = {
      id: "vid-1",
      kind: "video",
      index: 1,
      name: "demo.mp4",
      path: "/path/to/workspace/demo.mp4",
      size: 8192,
      mediaType: "video/mp4",
      previewUrl: "helm-media://demo.mp4",
    };
    const nonImg: AttachmentItem = { id: "file-1", kind: "code", index: 1, name: "a.ts" };

    expect(buildSideChatDraftMediaItems([img, incomplete, video, nonImg])).toEqual([
      {
        id: "att-1",
        kind: "image",
        label: "图片 2",
        name: "diagram.png",
        path: "/path/to/workspace/shot.png",
        size: 4096,
        index: 2,
        mediaType: "image/png",
        data: "iVBORw0KGgo=",
      },
      {
        id: "vid-1",
        kind: "video",
        label: "视频 1",
        name: "demo.mp4",
        path: "/path/to/workspace/demo.mp4",
        size: 8192,
        index: 1,
        mediaType: "video/mp4",
        data: undefined,
        previewUrl: "helm-media://demo.mp4",
      },
    ]);
  });

  it("renders image-only sent message visibly without an empty text bubble", () => {
    const img = makeImageAttachment({ id: "sent-1", data: "SENT=" });
    const userItem = {
      kind: "user" as const,
      id: "u1",
      text: "",
      images: [{ id: img.id, mediaType: "image/png", data: "SENT=" }],
      attachments: [img],
    };

    expect(buildSideChatMediaItems(userItem)).toMatchObject([
      { id: "sent-1", kind: "image", name: "shot.png", size: 1024, mediaType: "image/png", data: "SENT=" },
    ]);

    const markup = renderToStaticMarkup(React.createElement(SideChatUserItem, { item: userItem }));
    expect(markup).toContain("data:image/png;base64,SENT=");
    expect(markup).not.toContain("bg-user-bubble");
  });

  it("renders a file-only sent message using the filename", () => {
    const item = {
      kind: "user" as const,
      id: "u1",
      text: "",
      images: [],
      attachments: [{ id: "file-1", kind: "doc" as const, index: 1, name: "draft notes.md" }],
    };
    const markup = renderToStaticMarkup(React.createElement(SideChatUserItem, { item }));
    expect(markup).toContain("draft notes.md");
    expect(markup).not.toContain("bg-user-bubble");
  });
});
