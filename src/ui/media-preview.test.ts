import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { inlineClipboardImage } from "./AppContextMenu";

const { registerMediaFileMock, copyImageToClipboardMock } = vi.hoisted(() => ({
  registerMediaFileMock: vi.fn(),
  copyImageToClipboardMock: vi.fn(),
}));

vi.mock("../bridge", () => ({
  bridge: {
    registerMediaFile: registerMediaFileMock,
    copyImageToClipboard: copyImageToClipboardMock,
  },
}));

import {
  MAX_ZOOM,
  MIN_ZOOM,
  clampZoomScale,
  computeActualSizeScale,
  computeClickZoomScale,
  computeDoubleClickScale,
  computeEffectiveZoomPercent,
  computeFitScale,
  computeZoomBounds,
  copyImageItemToClipboard,
  createDragClickGuard,
  imageDataUrl,
  isRasterImagePath,
  isScaledTransform,
  isZoomedTransform,
  nextGalleryIndex,
  resetResolvedMediaUrlCacheForTests,
  resetResolvedVideoUrlCacheForTests,
  resolveAbsoluteMediaPath,
  resolveMediaUrlForPath,
  resolveRevealTarget,
  resolveVideoUrlForPath,
  videoFrameSrc,
  zoomAroundPoint,
} from "./MediaPreview";
import {
  Markdown,
  buildMediaItemFromCandidate,
  collectMarkdownImageRefs,
  hydrateImageCandidate,
  isImageFileRef,
  normalizeImageGalleryKey,
} from "./Markdown";

afterEach(() => {
  resetResolvedMediaUrlCacheForTests();
  resetResolvedVideoUrlCacheForTests();
  registerMediaFileMock.mockReset();
  copyImageToClipboardMock.mockReset();
  vi.unstubAllGlobals();
});

describe("thumbnail clipboard", () => {
  it("passes the original inline image to the native copy path", async () => {
    const image = inlineClipboardImage("data:image/webp;base64,YWJj");
    expect(image).toBeTruthy();
    expect(await copyImageItemToClipboard(image!, null)).toBe(true);
    expect(copyImageToClipboardMock).toHaveBeenCalledExactlyOnceWith({ mediaType: "image/webp", data: "YWJj" });
  });

  it.each(["data:text/plain;base64,YWJj", "data:image/png;base64,", "https://example.com/img.png"])(
    "leaves non-attachment sources alone (%s)", src => expect(inlineClipboardImage(src)).toBeNull(),
  );
});

describe("videoFrameSrc", () => {
  it("appends a first-frame time fragment when missing", () => {
    expect(videoFrameSrc("helm-media://localhost/abc123")).toBe(
      "helm-media://localhost/abc123#t=0.001",
    );
    expect(videoFrameSrc("blob:http://localhost:1420/id-1")).toBe(
      "blob:http://localhost:1420/id-1#t=0.001",
    );
  });

  it("preserves existing URL fragments and handles empty URLs", () => {
    expect(videoFrameSrc("helm-media://localhost/abc123#t=1.5")).toBe(
      "helm-media://localhost/abc123#t=1.5",
    );
    expect(videoFrameSrc("")).toBe("");
  });
});

describe("resolveMediaUrlForPath", () => {
  it("registers media paths once and caches the resolved URL", async () => {
    registerMediaFileMock.mockResolvedValue({
      url: "helm-media://localhost/token-1",
      mediaType: "video/mp4",
      size: 4096,
      name: "clip.mp4",
    });

    const [first, second] = await Promise.all([
      resolveVideoUrlForPath("/path/to/workspace/clip.mp4"),
      resolveMediaUrlForPath("/path/to/workspace/clip.mp4"),
    ]);

    expect(first).toBe("helm-media://localhost/token-1");
    expect(second).toBe("helm-media://localhost/token-1");
    expect(registerMediaFileMock).toHaveBeenCalledTimes(1);
  });

  it("evicts failed lookups so subsequent retries can succeed", async () => {
    registerMediaFileMock
      .mockRejectedValueOnce(new Error("temporary error"))
      .mockResolvedValueOnce({
        url: "helm-media://localhost/token-2",
        mediaType: "image/png",
        size: 8192,
        name: "large.png",
      });

    expect(await resolveVideoUrlForPath("/path/to/workspace/large.png")).toBeNull();
    expect(await resolveMediaUrlForPath("/path/to/workspace/large.png")).toBe(
      "helm-media://localhost/token-2",
    );
    expect(registerMediaFileMock).toHaveBeenCalledTimes(2);
  });
});

describe("MediaLightbox zoom, pan, navigation, and helpers", () => {
  it("clamps zoom scales and computes fit vs 1:1 actual pixel scales", () => {
    expect(clampZoomScale(0.1)).toBe(MIN_ZOOM);
    expect(clampZoomScale(20)).toBe(MAX_ZOOM);
    expect(clampZoomScale(Number.NaN)).toBe(1);

    // 2000x1000 image in 1000x800 viewport fits at 50% (0.5).
    const fitScale = computeFitScale(2000, 1000, 1000, 800);
    expect(fitScale).toBeCloseTo(0.5);
    expect(computeEffectiveZoomPercent(1, fitScale)).toBe(50);

    // Double-click toggles between fit (1) and 1:1 actual pixels (2x fit = 100%).
    const actualScale = computeActualSizeScale(fitScale);
    expect(actualScale).toBeCloseTo(2);
    expect(computeEffectiveZoomPercent(actualScale, fitScale)).toBe(100);
    expect(computeDoubleClickScale(1, fitScale)).toBeCloseTo(2);
    expect(computeDoubleClickScale(actualScale, fitScale)).toBe(1);

    // Small images already fitting at 1:1 zoom to 2x on double-click.
    expect(computeFitScale(400, 300, 1000, 800)).toBe(1);
    expect(computeDoubleClickScale(1, 1)).toBe(2);

    // Large image bounds allow reaching 800% actual pixels.
    expect(computeZoomBounds(0.5).max).toBe(16);

    // Chrome-style single-click focal zoom: fits large images to 1:1, magnifies near-1:1 to 2x,
    // and resets any zoomed/shrunk state back to fit (1).
    expect(computeClickZoomScale(1, 0.5)).toBeCloseTo(2);
    expect(computeClickZoomScale(1, 0.9)).toBe(2);
    expect(computeClickZoomScale(1, 1)).toBe(2);
    expect(computeClickZoomScale(2, 0.5)).toBe(1);
    expect(computeClickZoomScale(0.5, 1)).toBe(1);
  });

  it("zooms around the cursor point and resets pan when returning to fit or zooming out", () => {
    const zoomed = zoomAroundPoint({ scale: 1, x: 0, y: 0 }, 2, 100, -50);
    expect(zoomed.scale).toBe(2);
    expect(zoomed.x).toBe(-100);
    expect(zoomed.y).toBe(50);
    expect(isZoomedTransform(zoomed)).toBe(true);
    expect(isScaledTransform(zoomed)).toBe(true);

    // Zooming back to fit resets pan to origin.
    const backToFit = zoomAroundPoint(zoomed, 1, 100, -50);
    expect(backToFit).toEqual({ scale: 1, x: 0, y: 0 });
    expect(isZoomedTransform(backToFit)).toBe(false);
    expect(isScaledTransform(backToFit)).toBe(false);

    // Zooming below fit stays centered.
    const shrunk = zoomAroundPoint(zoomed, 0.5, 100, -50);
    expect(shrunk).toEqual({ scale: 0.5, x: 0, y: 0 });
    expect(isZoomedTransform(shrunk)).toBe(false);
    expect(isScaledTransform(shrunk)).toBe(true);
  });

  it("wraps gallery navigation cleanly in both directions", () => {
    expect(nextGalleryIndex(0, 4, -1)).toBe(3);
    expect(nextGalleryIndex(3, 4, 1)).toBe(0);
    expect(nextGalleryIndex(1, 4, 1)).toBe(2);
    expect(nextGalleryIndex(0, 0, 1)).toBe(0);
  });

  it("identifies raster images and resolves reveal targets safely", () => {
    for (const ext of ["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif", "heic"]) {
      expect(isRasterImagePath(`/tmp/shot.${ext}`)).toBe(true);
      expect(isRasterImagePath(`/tmp/shot.${ext.toUpperCase()}?v=1`)).toBe(true);
    }
    expect(isRasterImagePath("/tmp/icon.svg")).toBe(false);
    expect(isRasterImagePath("/tmp/doc.md")).toBe(false);

    expect(resolveRevealTarget("external:/tmp/a.png", "/path/to/workspace")).toEqual({
      cwd: "/path/to/workspace",
      relPath: "external:/tmp/a.png",
    });
    expect(resolveRevealTarget("/tmp/a.png")).toEqual({
      cwd: "/",
      relPath: "external:/tmp/a.png",
    });
    expect(resolveRevealTarget("assets/a.png", "/path/to/workspace")).toEqual({
      cwd: "/path/to/workspace",
      relPath: "assets/a.png",
    });
    expect(resolveRevealTarget("assets/a.png")).toBeNull();
    expect(imageDataUrl({ mediaType: "image/png", data: "AAAA" })).toBe(
      "data:image/png;base64,AAAA",
    );
    expect(imageDataUrl({ mediaType: "image/png" })).toBeNull();
  });

  it("copies images via native bridge when available and falls back to Clipboard API", async () => {
    copyImageToClipboardMock.mockResolvedValueOnce(undefined);
    const copiedNative = await copyImageItemToClipboard(
      { id: "1", kind: "image", label: "shot", path: "/tmp/shot.png" },
      "helm-media://localhost/tok",
    );
    expect(copiedNative).toBe(true);
    expect(copyImageToClipboardMock).toHaveBeenCalledWith({ path: "/tmp/shot.png" });

    copyImageToClipboardMock.mockRejectedValueOnce(new Error("fallback"));
    const writeMock = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { write: writeMock } });
    vi.stubGlobal(
      "ClipboardItem",
      class MockClipboardItem {
        constructor(public items: Record<string, Blob>) {}
      },
    );
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        blob: async () => new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }),
      }),
    );

    const copiedFallback = await copyImageItemToClipboard(
      { id: "2", kind: "image", label: "shot", data: "iVBORw==", mediaType: "image/png" },
      "data:image/png;base64,iVBORw==",
    );
    expect(copiedFallback).toBe(true);
    expect(writeMock).toHaveBeenCalledTimes(1);
  });

  it("resolves relative paths with cwd and retries native inline data if native path copy fails", async () => {
    expect(resolveAbsoluteMediaPath("assets/shot.png", "/path/to/workspace/")).toBe(
      "/path/to/workspace/assets/shot.png",
    );
    expect(resolveAbsoluteMediaPath("external:/tmp/shot.png", "/path/to/workspace")).toBe(
      "/tmp/shot.png",
    );
    expect(resolveAbsoluteMediaPath("assets/shot.png")).toBeUndefined();

    copyImageToClipboardMock
      .mockRejectedValueOnce(new Error("missing file"))
      .mockResolvedValueOnce(undefined);
    const copied = await copyImageItemToClipboard(
      {
        id: "rel-1",
        kind: "image",
        label: "shot",
        path: "assets/shot.png",
        data: "iVBORw==",
        mediaType: "image/png",
      },
      null,
      "/path/to/workspace",
    );
    expect(copied).toBe(true);
    expect(copyImageToClipboardMock).toHaveBeenNthCalledWith(1, {
      path: "/path/to/workspace/assets/shot.png",
    });
    expect(copyImageToClipboardMock).toHaveBeenNthCalledWith(2, {
      data: "iVBORw==",
      mediaType: "image/png",
    });
  });

  it("does not let drag-to-pan suppression swallow a subsequent backdrop click", async () => {
    const guard = createDragClickGuard();
    // Scenario 1: trailing backdrop click consumes suppression once, next click closes.
    guard.suppressNext();
    expect(guard.consumeBackdropClick()).toBe(true);
    expect(guard.consumeBackdropClick()).toBe(false);

    // Scenario 2: releasing over <img> clears suppression immediately.
    guard.suppressNext();
    guard.clear();
    expect(guard.consumeBackdropClick()).toBe(false);

    // Scenario 3: no click event follows pointerup -> macrotask timer clears it.
    guard.suppressNext();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(guard.consumeBackdropClick()).toBe(false);
  });
});

describe("Markdown assistant image gallery extraction", () => {
  it("hydrates workspace-relative image candidates without preloaded content via readWorkspaceFile", async () => {
    const unhydrated = {
      relPath: "services/app/docs/shot.png",
      fileName: "shot.png",
      dirPath: "services/app/docs",
      inSession: false,
      suffixScore: 1,
      exactMatch: false,
    };

    // Never leak a bare relative path into MediaLightbox when unhydrated.
    expect(buildMediaItemFromCandidate(unhydrated, 0).path).toBeUndefined();

    const readWorkspaceFile = vi.fn().mockResolvedValue({
      path: "services/app/docs/shot.png",
      name: "shot.png",
      size: 6 * 1024 * 1024,
      isBinary: true,
      isImage: true,
      truncated: false,
      content: null,
      mediaType: "image/png",
      imageData: null,
      mediaUrl: "helm-media://localhost/hydrated-tok",
      absPath: "/path/to/workspace/services/app/docs/shot.png",
      language: null,
    });
    const hydrated = await hydrateImageCandidate(
      { readWorkspaceFile },
      "/path/to/workspace",
      unhydrated,
    );
    expect(readWorkspaceFile).toHaveBeenCalledWith(
      "/path/to/workspace",
      "services/app/docs/shot.png",
    );
    expect(hydrated).not.toBeNull();
    expect(registerMediaFileMock).not.toHaveBeenCalled();

    const item = buildMediaItemFromCandidate(hydrated!, 0);
    expect(item).toMatchObject({
      name: "shot.png",
      size: 6 * 1024 * 1024,
      mediaType: "image/png",
      previewUrl: "helm-media://localhost/hydrated-tok",
      path: "/path/to/workspace/services/app/docs/shot.png",
    });

    // Returns null if hydration fails so callers do not fall back to relative paths.
    const failingRead = vi.fn().mockRejectedValue(new Error("blocked"));
    expect(
      await hydrateImageCandidate({ readWorkspaceFile: failingRead }, "/path/to/workspace", unhydrated),
    ).toBeNull();
  });

  it("collects unique raster image references in document order across links, images, code, plain text, and details", () => {
    const md = [
      "已生成 4 张截图：",
      "- 第一张：[首页](file:///tmp/01-home.png)",
      "- 重复引用：`/private/tmp/01-home.png`",
      "- 第二张：![列表页](/tmp/02%20list.webp)",
      "- 第三张：`assets/03-detail.avif` 和矢量图 `assets/logo.svg`（应忽略）",
      "- 网络图片：![remote](https://example.com/banner.png)（应忽略）",
      "```ts",
      'const ignored = "assets/ignored-in-code.png";',
      "```",
      "<details><summary>更多</summary>",
      "第四张在 /tmp/04-settings.heic 中。",
      "</details>",
    ].join("\n");

    const refs = collectMarkdownImageRefs(md);
    expect(refs.map((r) => normalizeImageGalleryKey(r.rawPath))).toEqual([
      "/tmp/01-home.png",
      "/tmp/02 list.webp",
      "assets/03-detail.avif",
      "/tmp/04-settings.heic",
    ]);
    expect(isImageFileRef("assets/03-detail.avif")).toBe(true);
    expect(isImageFileRef("assets/logo.svg")).toBe(false);

    const multiBlockRefs = collectMarkdownImageRefs([
      "第一段 [a.png](docs/a.png)",
      "第二段 `docs/b.jpg` 和重复的 [a](docs/a.png)",
    ]);
    expect(multiBlockRefs.map((r) => r.rawPath)).toEqual(["docs/a.png", "docs/b.jpg"]);
  });

  it("renders lightbox preview hints on image links and keeps non-image links unchanged", () => {
    const html = renderToStaticMarkup(
      createElement(Markdown, {
        text: "截图 [shot.png](file:///tmp/shot.png) 和代码 [app.ts](file:///tmp/app.ts)",
      }),
    );
    expect(html).toContain("⌘/Ctrl+点击在右侧打开");
    expect(html).toContain("在右侧查看 /tmp/app.ts");
  });
});
