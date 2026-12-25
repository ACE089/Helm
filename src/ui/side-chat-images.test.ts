import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FileMeta, PluginInfo, ProjectFileImage } from "../bridge/types";
import type { AttachmentItem } from "../chat/composer-model";
import { isAcp, registerPlugins, type HarnessId } from "../harness";
import { rejectsSideChatImages, useApp } from "../app-store";
import { createChatState } from "../chat/reducer";
import { extractClipboardImageFiles } from "./image-files";
import {
  attachSideChatBrowserFiles,
  attachSideChatImagePaths,
  buildSideChatDraftMediaItems,
  hasSideChatSendContent,
  readSideChatBrowserImages,
  readSideChatImagePaths,
} from "./side-chat-images";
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

describe("side chat image reading and attachment guards", () => {
  it("reads image paths, skips non-images without calling readImageFile, and surfaces errors", async () => {
    const inspectFile = vi.fn(async (path: string): Promise<FileMeta> => {
      if (path.endsWith(".png")) {
        return {
          path,
          name: path.split("/").pop()!,
          size: 2048,
          isImage: true,
          fileKind: "image",
          mediaType: "image/png",
        };
      }
      return {
        path,
        name: path.split("/").pop()!,
        size: 128,
        isImage: false,
        fileKind: "code",
        mediaType: null,
      };
    });
    const readImageFile = vi.fn(async (path: string): Promise<ProjectFileImage> => {
      if (path.includes("too-big")) {
        throw { message: "图片超过 5 MB，请压缩后再添加" };
      }
      return {
        name: path.split("/").pop()!,
        mediaType: "image/png",
        data: "AAA=",
      };
    });

    const mixed = await readSideChatImagePaths(
      ["/path/to/workspace/a.png", "/path/to/workspace/notes.ts"],
      { inspectFile, readImageFile },
    );
    expect(mixed.images).toHaveLength(1);
    expect(mixed.images[0]).toMatchObject({
      kind: "image",
      name: "a.png",
      path: "/path/to/workspace/a.png",
      size: 2048,
      mediaType: "image/png",
      data: "AAA=",
    });
    expect(mixed.skippedCount).toBe(1);
    expect(mixed.errors).toEqual([]);
    expect(readImageFile).toHaveBeenCalledTimes(1);

    const tooBig = await readSideChatImagePaths(["/path/to/workspace/too-big.png"], {
      inspectFile,
      readImageFile,
    });
    expect(tooBig.images).toEqual([]);
    expect(tooBig.errors).toEqual(["图片超过 5 MB，请压缩后再添加"]);
  });

  it("falls back to readImageFile when inspectFile fails", async () => {
    const inspectFile = vi.fn(async () => {
      throw new Error("stat unavailable");
    });
    const readImageFile = vi.fn(async (): Promise<ProjectFileImage> => ({
      name: "shot.webp",
      mediaType: "image/webp",
      data: "BBB=",
    }));

    const result = await readSideChatImagePaths(["/path/to/workspace/shot.webp"], {
      inspectFile,
      readImageFile,
    });
    expect(result.images).toHaveLength(1);
    expect(result.images[0]).toMatchObject({
      name: "shot.webp",
      mediaType: "image/webp",
      data: "BBB=",
    });
    expect(result.skippedCount).toBe(0);
    expect(result.errors).toEqual([]);
  });

  it("blocks native path and browser file attachments when runtime rejects images", async () => {
    const onAdd = vi.fn();
    const onToast = vi.fn();
    const inspectFile = vi.fn();
    const readImageFile = vi.fn();

    await attachSideChatImagePaths({
      paths: ["/path/to/workspace/a.png"],
      supportsImages: false,
      onAdd,
      onToast,
      inspectFile,
      readImageFile,
    });
    expect(onAdd).not.toHaveBeenCalled();
    expect(inspectFile).not.toHaveBeenCalled();
    expect(readImageFile).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith("此运行环境不支持图片", "warn");

    onToast.mockClear();
    const file = new File(["png"], "paste.png", { type: "image/png" });
    await attachSideChatBrowserFiles({
      files: [file],
      supportsImages: false,
      onAdd,
      onToast,
    });
    expect(onAdd).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith("此运行环境不支持图片", "warn");
  });

  it("routes mixed native paths and browser files cleanly and reports rejected/failed files", async () => {
    const nativeFile = Object.assign(new File(["x"], "native.png", { type: "image/png" }), {
      path: "/path/to/workspace/native.png",
    });
    const browserImg = new File(["y"], "clip.png", { type: "image/png" });
    const browserTxt = new File(["z"], "readme.txt", { type: "text/plain" });
    const onAdd = vi.fn();
    const onToast = vi.fn();

    await attachSideChatBrowserFiles({
      files: [nativeFile, browserImg, browserTxt],
      supportsImages: true,
      onAdd,
      onToast,
      inspectFile: async (path) => ({
        path,
        name: "native.png",
        size: 100,
        isImage: true,
        fileKind: "image",
        mediaType: "image/png",
      }),
      readImageFile: async () => ({
        name: "native.png",
        mediaType: "image/png",
        data: "NATIVE=",
      }),
      readAttachment: async (file) => makeImageAttachment({ id: "clip-1", name: file.name, data: "CLIP=" }),
    });

    expect(onAdd).toHaveBeenCalledTimes(1);
    const added = onAdd.mock.calls[0][0] as AttachmentItem[];
    expect(added.map((item) => item.data)).toEqual(["NATIVE=", "CLIP="]);
    expect(onToast).toHaveBeenCalledWith("已跳过非图片或无法读取的文件", "warn");

    onAdd.mockClear();
    onToast.mockClear();
    const failed = await readSideChatBrowserImages([browserImg], async () => {
      throw new Error("decode failed");
    });
    expect(failed.images).toEqual([]);
    expect(failed.failedNames).toEqual(["clip.png"]);

    await attachSideChatBrowserFiles({
      files: [browserTxt],
      supportsImages: true,
      onAdd,
      onToast,
    });
    expect(onAdd).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith("侧边聊天仅支持添加图片文件", "warn");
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

describe("side chat send gating, preview items, and image-only rendering", () => {
  it("allows image-only send and blocks completely empty drafts", () => {
    expect(hasSideChatSendContent("", 0, 0)).toBe(false);
    expect(hasSideChatSendContent("   \n ", 0, 0)).toBe(false);
    expect(hasSideChatSendContent("", 0, 1)).toBe(true);
    expect(hasSideChatSendContent("   ", 0, 2)).toBe(true);
    expect(hasSideChatSendContent("", 1, 0)).toBe(true);
    expect(hasSideChatSendContent("hello", 0, 0)).toBe(true);
  });

  it("builds draft preview items for MediaLightbox with metadata preserved", () => {
    const img = makeImageAttachment({ id: "att-1", index: 2, name: "diagram.png", size: 4096 });
    const incomplete = makeImageAttachment({ id: "att-2", data: undefined });
    const nonImg: AttachmentItem = { id: "file-1", kind: "code", index: 1, name: "a.ts" };

    expect(buildSideChatDraftMediaItems([img, incomplete, nonImg])).toEqual([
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
});
