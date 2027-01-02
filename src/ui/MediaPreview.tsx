import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

import { bridge } from "../bridge";
import type { UserImage } from "../chat/types";
import { msg, useUiLanguage } from "../locale";
import {
  IconCheck,
  IconChevronRight,
  IconCopy,
  IconFolder,
  IconImage,
  IconJumpToSource,
  IconMinus,
  IconPlus,
  IconVideo,
  IconX,
} from "./Icons";
import { isImeComposing } from "./ime";

export interface MediaPreviewItem {
  id: string;
  kind: "image" | "video";
  label: string;
  name?: string;
  path?: string;
  size?: number;
  index?: number;
  mediaType?: string;
  data?: string;
  previewUrl?: string;
  loading?: boolean;
}

export interface ImageViewTransform {
  scale: number;
  x: number;
  y: number;
}

export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 8;
export const ZOOM_STEP = 1.25;
const MAX_RELATIVE_SCALE = 24;
const FIT_EPSILON = 0.01;
const DRAG_CLICK_THRESHOLD_PX = 4;

const IDENTITY_TRANSFORM: ImageViewTransform = { scale: 1, x: 0, y: 0 };
const RASTER_IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|ico|avif|heic)$/i;

const resolvedMediaUrlCache = new Map<string, Promise<string | null>>();

export function resetResolvedMediaUrlCacheForTests(): void {
  resolvedMediaUrlCache.clear();
}

export const resetResolvedVideoUrlCacheForTests = resetResolvedMediaUrlCacheForTests;

export function isRasterImagePath(path: string): boolean {
  const clean = path.split(/[?#]/, 1)[0];
  return RASTER_IMAGE_EXT_RE.test(clean);
}

export function resolveMediaUrlForPath(path: string): Promise<string | null> {
  const existing = resolvedMediaUrlCache.get(path);
  if (existing) return existing;
  if (!bridge?.registerMediaFile) {
    return Promise.resolve(null);
  }
  const promise = bridge
    .registerMediaFile(path)
    .then((media) => media.url || null)
    .catch(() => {
      resolvedMediaUrlCache.delete(path);
      return null;
    });
  resolvedMediaUrlCache.set(path, promise);
  return promise;
}

export const resolveVideoUrlForPath = resolveMediaUrlForPath;

/** Append a tiny timestamp fragment so WebKit/Chromium paints the first video frame at rest. */
export function videoFrameSrc(url: string): string {
  if (!url) return "";
  return url.includes("#") ? url : `${url}#t=0.001`;
}

export function formatMediaFileSize(bytes?: number): string | null {
  if (!bytes || bytes <= 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function imageDataUrl(
  item: Pick<MediaPreviewItem, "mediaType" | "data"> | null | undefined,
): string | null {
  if (!item?.data || !item?.mediaType) return null;
  return `data:${item.mediaType};base64,${item.data}`;
}

export function clampZoomScale(scale: number, min = MIN_ZOOM, max = MAX_ZOOM): number {
  if (!Number.isFinite(scale)) return 1;
  return Math.min(max, Math.max(min, scale));
}

export function computeFitScale(
  naturalWidth: number,
  naturalHeight: number,
  maxWidth: number,
  maxHeight: number,
): number {
  if (naturalWidth <= 0 || naturalHeight <= 0 || maxWidth <= 0 || maxHeight <= 0) {
    return 1;
  }
  const ratio = Math.min(maxWidth / naturalWidth, maxHeight / naturalHeight, 1);
  return ratio > 0 ? ratio : 1;
}

export function computeActualSizeScale(fitScale: number): number {
  if (Number.isFinite(fitScale) && fitScale > 0 && fitScale < 0.99) {
    return Math.min(MAX_RELATIVE_SCALE, 1 / fitScale);
  }
  return 2;
}

export function computeZoomBounds(fitScale: number): { min: number; max: number } {
  const safeFit = Number.isFinite(fitScale) && fitScale > 0 ? fitScale : 1;
  const max = Math.min(MAX_RELATIVE_SCALE, Math.max(MAX_ZOOM, MAX_ZOOM / safeFit));
  return { min: MIN_ZOOM, max };
}

export function computeDoubleClickScale(currentScale: number, fitScale: number): number {
  return Math.abs(currentScale - 1) > FIT_EPSILON ? 1 : computeActualSizeScale(fitScale);
}

export function computeClickZoomScale(currentScale: number, fitScale: number): number {
  if (Math.abs(currentScale - 1) > FIT_EPSILON) return 1;
  if (Number.isFinite(fitScale) && fitScale > 0 && fitScale < 0.8) {
    return Math.min(MAX_RELATIVE_SCALE, 1 / fitScale);
  }
  return 2;
}

export function computeEffectiveZoomPercent(scale: number, fitScale: number): number {
  const safeFit = Number.isFinite(fitScale) && fitScale > 0 ? fitScale : 1;
  return Math.max(1, Math.round(scale * safeFit * 100));
}

export function zoomAroundPoint(
  prev: ImageViewTransform,
  nextScale: number,
  pointerOffsetX: number,
  pointerOffsetY: number,
  bounds?: { min?: number; max?: number },
): ImageViewTransform {
  const clamped = clampZoomScale(nextScale, bounds?.min ?? MIN_ZOOM, bounds?.max ?? MAX_ZOOM);
  if (clamped <= 1 + FIT_EPSILON && clamped >= 1 - FIT_EPSILON) {
    return IDENTITY_TRANSFORM;
  }
  if (clamped < 1) {
    return { scale: clamped, x: 0, y: 0 };
  }
  const prevScale = prev.scale > 0 ? prev.scale : 1;
  const ratio = clamped / prevScale;
  return {
    scale: clamped,
    x: pointerOffsetX - (pointerOffsetX - prev.x) * ratio,
    y: pointerOffsetY - (pointerOffsetY - prev.y) * ratio,
  };
}

export function nextGalleryIndex(currentIndex: number, length: number, delta: number): number {
  if (length <= 0) return 0;
  return (((currentIndex + delta) % length) + length) % length;
}

export function isZoomedTransform(transform: ImageViewTransform): boolean {
  return transform.scale > 1 + FIT_EPSILON;
}

export function isScaledTransform(transform: ImageViewTransform): boolean {
  return Math.abs(transform.scale - 1) > FIT_EPSILON;
}

export function resolveRevealTarget(
  path: string | undefined,
  cwd?: string,
): { cwd: string; relPath: string } | null {
  const trimmed = path?.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("external:/") || trimmed.startsWith("external:~/")) {
    return { cwd: cwd || "/", relPath: trimmed };
  }
  if (trimmed.startsWith("/") || trimmed.startsWith("~/")) {
    return { cwd: cwd || "/", relPath: `external:${trimmed}` };
  }
  if (cwd) {
    return { cwd, relPath: trimmed };
  }
  return null;
}

function errorMessageOf(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (
    err &&
    typeof err === "object" &&
    "message" in err &&
    typeof (err as { message?: unknown }).message === "string"
  ) {
    return (err as { message: string }).message;
  }
  return String(err);
}

async function blobToPngBlob(blob: Blob): Promise<Blob> {
  if (blob.type === "image/png") return blob;
  if (typeof document === "undefined" || typeof createImageBitmap === "undefined") {
    return blob;
  }
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return blob;
    ctx.drawImage(bitmap, 0, 0);
    const converted = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((result) => resolve(result), "image/png"),
    );
    return converted ?? blob;
  } finally {
    bitmap.close();
  }
}

export function resolveAbsoluteMediaPath(
  path: string | undefined,
  cwd?: string,
): string | undefined {
  const trimmed = path?.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("external:/") || trimmed.startsWith("external:~/")) {
    return trimmed.slice("external:".length);
  }
  if (trimmed.startsWith("/") || trimmed.startsWith("~/")) {
    return trimmed;
  }
  if (cwd) {
    return `${cwd.replace(/\/+$/, "")}/${trimmed.replace(/^\/+/, "")}`;
  }
  return undefined;
}

export interface DragClickGuard {
  suppressNext: () => void;
  consumeBackdropClick: () => boolean;
  clear: () => void;
}

export function createDragClickGuard(): DragClickGuard {
  let suppressed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const clear = () => {
    suppressed = false;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  return {
    suppressNext: () => {
      clear();
      suppressed = true;
      timer = setTimeout(() => {
        suppressed = false;
        timer = null;
      }, 0);
    },
    consumeBackdropClick: () => {
      if (!suppressed) return false;
      clear();
      return true;
    },
    clear,
  };
}

async function rasterizeImageUrlToPngBase64(src: string, scaleHint = 1): Promise<string | null> {
  if (typeof Image === "undefined" || typeof document === "undefined") return null;
  return await new Promise<string | null>((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const baseW = Math.max(1, img.naturalWidth || 512);
        const baseH = Math.max(1, img.naturalHeight || 512);
        const factor = Math.min(Math.max(1, scaleHint), 4096 / Math.max(baseW, baseH));
        const w = Math.max(1, Math.min(4096, Math.round(baseW * factor)));
        const h = Math.max(1, Math.min(4096, Math.round(baseH * factor)));
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve(null);
          return;
        }
        ctx.drawImage(img, 0, 0, w, h);
        const dataUrl = canvas.toDataURL("image/png");
        const comma = dataUrl.indexOf(",");
        resolve(comma >= 0 ? dataUrl.slice(comma + 1) : null);
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

export async function copyImageItemToClipboard(
  item: MediaPreviewItem,
  resolvedUrl: string | null,
  cwd?: string,
): Promise<boolean> {
  const isSvg = item.mediaType?.toLowerCase() === "image/svg+xml";
  let src = resolvedUrl ?? imageDataUrl(item);
  if (isSvg && src) {
    const pngBase64 = await rasterizeImageUrlToPngBase64(src, 2);
    if (pngBase64) {
      // The browser may not support decoding SVG with createImageBitmap.
      src = `data:image/png;base64,${pngBase64}`;
      if (bridge?.copyImageToClipboard) {
        try {
          await bridge.copyImageToClipboard({ data: pngBase64, mediaType: "image/png" });
          return true;
        } catch {
          // Use the same PNG for the web clipboard below.
        }
      }
    }
  }

  if (!isSvg && bridge?.copyImageToClipboard && (item.path || item.data)) {
    const absPath = resolveAbsoluteMediaPath(item.path, cwd);
    if (absPath) {
      try {
        await bridge.copyImageToClipboard({ path: absPath });
        return true;
      } catch {
        // Retry with inline data below before falling back to Web Clipboard API.
      }
    }
    if (item.data) {
      try {
        await bridge.copyImageToClipboard({ data: item.data, mediaType: item.mediaType });
        return true;
      } catch {
        // Fall through to Web Clipboard API fallback (e.g., browser preview or unsupported OS path).
      }
    }
  }

  if (
    !src ||
    typeof navigator === "undefined" ||
    !navigator.clipboard?.write ||
    typeof ClipboardItem === "undefined"
  ) {
    return false;
  }
  try {
    const response = await fetch(src);
    if (!response.ok) return false;
    const rawBlob = await response.blob();
    const pngBlob = await blobToPngBlob(rawBlob);
    await navigator.clipboard.write([new ClipboardItem({ [pngBlob.type || "image/png"]: pngBlob })]);
    return true;
  } catch {
    return false;
  }
}

export function useResolvedMediaSrc(
  src?: string,
  path?: string,
  fallbackDataUrl?: string | null,
): {
  url: string | null;
  loading: boolean;
} {
  const immediate = src || fallbackDataUrl || null;
  const [resolved, setResolved] = useState<string | null>(immediate);
  const [loading, setLoading] = useState(!immediate && Boolean(path));

  useEffect(() => {
    if (immediate) {
      setResolved(immediate);
      setLoading(false);
      return;
    }
    if (!path) {
      setResolved(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void resolveMediaUrlForPath(path).then((url) => {
      if (cancelled) return;
      setResolved(url);
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [immediate, path]);

  return {
    url: immediate ?? resolved,
    loading: immediate ? false : loading,
  };
}

export function useResolvedVideoSrc(src?: string, path?: string): {
  url: string | null;
  loading: boolean;
} {
  return useResolvedMediaSrc(src, path, null);
}

export function VideoThumbnail({
  src,
  path,
  alt,
  title,
  className = "",
  playIconSize = 16,
  badge,
  onClick,
  onDoubleClick,
}: {
  src?: string;
  path?: string;
  alt: string;
  title?: string;
  className?: string;
  playIconSize?: number;
  badge?: ReactNode;
  onClick?: (event: MouseEvent<HTMLDivElement>) => void;
  onDoubleClick?: (event: MouseEvent<HTMLDivElement>) => void;
}) {
  const { url } = useResolvedMediaSrc(src, path);
  const [frameReady, setFrameReady] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFrameReady(false);
    setFailed(false);
  }, [url]);

  const showVideo = Boolean(url) && !failed;

  return (
    <div
      role={onClick || onDoubleClick ? "button" : undefined}
      tabIndex={onClick || onDoubleClick ? 0 : undefined}
      aria-label={alt}
      title={title}
      onClick={onClick}
      onDoubleClick={onDoubleClick}
      onKeyDown={
        onClick || onDoubleClick
          ? (event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                if (onClick) onClick(event as unknown as MouseEvent<HTMLDivElement>);
                else if (onDoubleClick) onDoubleClick(event as unknown as MouseEvent<HTMLDivElement>);
              }
            }
          : undefined
      }
      className={`relative flex select-none items-center justify-center overflow-hidden bg-zinc-900 text-white ${className}`}
    >
      {showVideo && (
        <video
          src={videoFrameSrc(url!)}
          muted
          playsInline
          preload="metadata"
          aria-hidden="true"
          onLoadedMetadata={(event) => {
            const video = event.currentTarget;
            if (video.currentTime === 0 && Number.isFinite(video.duration) && video.duration > 0) {
              try {
                video.currentTime = Math.min(0.01, video.duration * 0.05);
              } catch {
                // ignore seek errors on non-seekable streams
              }
            }
          }}
          onLoadedData={() => setFrameReady(true)}
          onSeeked={() => setFrameReady(true)}
          onError={() => {
            setFailed(true);
            setFrameReady(false);
          }}
          className={`h-full w-full object-cover transition-opacity duration-200 ${
            frameReady ? "opacity-100" : "opacity-0"
          }`}
        />
      )}

      {/* Subtle play badge: translucent pill over loaded frame, clean triangle over dark fallback */}
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute flex items-center justify-center rounded-full transition-transform duration-150 ${
          frameReady
            ? "h-7 w-7 bg-black/55 text-white shadow-sm ring-1 ring-white/20 backdrop-blur-[2px]"
            : "text-white/90"
        }`}
      >
        <svg
          width={frameReady ? Math.max(12, playIconSize - 2) : playIconSize}
          height={frameReady ? Math.max(12, playIconSize - 2) : playIconSize}
          viewBox="0 0 24 24"
          fill="currentColor"
          className="translate-x-[0.5px]"
        >
          <path d="M8 5.14v14l11-7-11-7z" />
        </svg>
      </span>

      {badge}
    </div>
  );
}

function LightboxThumbnailImage({ item }: { item: MediaPreviewItem }) {
  const { url } = useResolvedMediaSrc(item.previewUrl, item.path, imageDataUrl(item));
  if (!url) {
    return (
      <span className="flex h-full w-full items-center justify-center bg-zinc-900 text-white/60">
        <IconImage size={14} />
      </span>
    );
  }
  return (
    <img
      src={url}
      alt={item.label}
      draggable={false}
      className="h-full w-full object-cover"
    />
  );
}

export function MediaLightbox({
  items,
  index,
  onChangeIndex,
  onClose,
  cwd,
  returnFocusTo,
}: {
  items: MediaPreviewItem[];
  index: number;
  onChangeIndex: (next: number) => void;
  onClose: () => void;
  cwd?: string;
  returnFocusTo?: HTMLElement | null;
}) {
  useUiLanguage();
  const current = items[index] ?? null;
  const isVideo = current?.kind === "video";
  const isSvg = !isVideo && current?.mediaType?.toLowerCase() === "image/svg+xml";
  const fallbackDataUrl = !isVideo ? imageDataUrl(current) : null;
  const { url: resolvedMediaUrl, loading: urlLoading } = useResolvedMediaSrc(
    current?.previewUrl,
    current?.path,
    fallbackDataUrl,
  );
  const mediaLoading = Boolean(current?.loading) || urlLoading;

  const [videoError, setVideoError] = useState(false);
  const [imageError, setImageError] = useState(false);
  const [imageLoaded, setImageLoaded] = useState(false);
  const [transform, setTransform] = useState<ImageViewTransform>(IDENTITY_TRANSFORM);
  const [dragging, setDragging] = useState(false);
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);
  const [viewportSize, setViewportSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [actionFeedback, setActionFeedback] = useState<{
    text: string;
    tone: "info" | "error";
  } | null>(null);
  const [copiedImage, setCopiedImage] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);

  const dialogRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(returnFocusTo ?? null);
  returnFocusRef.current = returnFocusTo ?? null;
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dragClickGuardRef = useRef<DragClickGuard | null>(null);
  if (!dragClickGuardRef.current) {
    dragClickGuardRef.current = createDragClickGuard();
  }
  const dragRef = useRef<{
    active: boolean;
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
  }>({
    active: false,
    pointerId: -1,
    startX: 0,
    startY: 0,
    originX: 0,
    originY: 0,
    moved: false,
  });

  // Focus modal dialog on open and restore focus to the trigger element when closing.
  useEffect(() => {
    const previousFocus =
      typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
    dialogRef.current?.focus({ preventScroll: true });
    return () => {
      const target = returnFocusRef.current ?? previousFocus;
      if (target && target.isConnected) {
        target.focus({ preventScroll: true });
      }
    };
  }, []);

  useEffect(() => {
    return () => {
      if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      dragClickGuardRef.current?.clear();
    };
  }, []);

  const showFeedback = useCallback((text: string, tone: "info" | "error" = "info") => {
    setActionFeedback({ text, tone });
    if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    feedbackTimerRef.current = setTimeout(() => setActionFeedback(null), 1800);
  }, []);

  // Track viewport size so double-click 1:1 pixel zoom stays accurate across window resizes.
  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const measure = () => {
      const nextW = Math.max(0, el.clientWidth - 96);
      const nextH = Math.max(0, el.clientHeight - 32);
      setViewportSize((prev) =>
        Math.abs(prev.w - nextW) > 1 || Math.abs(prev.h - nextH) > 1
          ? { w: nextW, h: nextH }
          : prev,
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [current?.id]);

  // Reset media state and zoom/pan whenever switching gallery items or sources.
  useEffect(() => {
    setVideoError(false);
    setImageError(false);
    setImageLoaded(false);
    setOpenError(null);
    setTransform(IDENTITY_TRANSFORM);
    setDragging(false);
    setNaturalSize(null);
    setCopiedImage(false);
    dragRef.current.active = false;
    dragRef.current.moved = false;
    dragClickGuardRef.current?.clear();
  }, [current?.id, resolvedMediaUrl]);

  // Handle cached/already-decoded images without getting stuck on a loading spinner.
  useLayoutEffect(() => {
    const img = imgRef.current;
    if (isVideo || !img || !resolvedMediaUrl) return;
    if (img.complete && img.naturalWidth > 0) {
      setImageLoaded(true);
      setNaturalSize({ w: img.naturalWidth, h: img.naturalHeight });
    }
  }, [isVideo, resolvedMediaUrl, current?.id]);

  const fitScale = useMemo(
    () =>
      naturalSize
        ? computeFitScale(naturalSize.w, naturalSize.h, viewportSize.w, viewportSize.h)
        : 1,
    [naturalSize, viewportSize.h, viewportSize.w],
  );
  const zoomBounds = useMemo(() => computeZoomBounds(fitScale), [fitScale]);
  const zoomed = isZoomedTransform(transform);
  const scaled = isScaledTransform(transform);
  const effectivePercent = computeEffectiveZoomPercent(transform.scale, fitScale);
  const zoomedRef = useRef(zoomed);
  zoomedRef.current = zoomed;

  const stepZoom = useCallback(
    (factor: number) => {
      setTransform((prev) => zoomAroundPoint(prev, prev.scale * factor, 0, 0, zoomBounds));
    },
    [zoomBounds],
  );

  const resetZoom = useCallback(() => {
    setTransform(IDENTITY_TRANSFORM);
  }, []);

  // Attach non-passive wheel listener so mouse wheel / trackpad pinch zooms around cursor,
  // while horizontal trackpad swipes pan smoothly when zoomed.
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || isVideo || !current || imageError || !resolvedMediaUrl) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      event.stopPropagation();
      const rect = viewport.getBoundingClientRect();
      const pointerOffsetX = event.clientX - (rect.left + rect.width / 2);
      const pointerOffsetY = event.clientY - (rect.top + rect.height / 2);
      setTransform((prev) => {
        if (
          isZoomedTransform(prev) &&
          !event.ctrlKey &&
          !event.metaKey &&
          Math.abs(event.deltaX) > Math.abs(event.deltaY) &&
          Math.abs(event.deltaX) > 0
        ) {
          return {
            scale: prev.scale,
            x: prev.x - event.deltaX,
            y: prev.y - event.deltaY,
          };
        }
        const sensitivity = event.ctrlKey ? 0.01 : 0.0022;
        const factor = Math.exp(-Math.max(-240, Math.min(240, event.deltaY)) * sensitivity);
        if (!Number.isFinite(factor) || factor <= 0 || Math.abs(factor - 1) < 0.001) return prev;
        return zoomAroundPoint(prev, prev.scale * factor, pointerOffsetX, pointerOffsetY, zoomBounds);
      });
    };
    viewport.addEventListener("wheel", onWheel, { passive: false });
    return () => viewport.removeEventListener("wheel", onWheel);
  }, [current, imageError, isVideo, resolvedMediaUrl, zoomBounds]);

  useEffect(() => {
    if (!current) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (!isVideo && !event.altKey) {
        if (event.key === "0") {
          event.preventDefault();
          event.stopPropagation();
          resetZoom();
          return;
        }
        if (event.key === "+" || event.key === "=") {
          event.preventDefault();
          event.stopPropagation();
          stepZoom(ZOOM_STEP);
          return;
        }
        if (event.key === "-") {
          event.preventDefault();
          event.stopPropagation();
          stepZoom(1 / ZOOM_STEP);
          return;
        }
      }
      if (items.length <= 1) {
        if (!isVideo && zoomedRef.current && !event.metaKey && !event.ctrlKey && !event.altKey) {
          const PAN_STEP = 80;
          const delta =
            event.key === "ArrowLeft" ? [PAN_STEP, 0]
            : event.key === "ArrowRight" ? [-PAN_STEP, 0]
            : event.key === "ArrowUp" ? [0, PAN_STEP]
            : event.key === "ArrowDown" ? [0, -PAN_STEP]
            : null;
          if (delta) {
            event.preventDefault();
            event.stopPropagation();
            setTransform((prev) =>
              isZoomedTransform(prev)
                ? { scale: prev.scale, x: prev.x + delta[0], y: prev.y + delta[1] }
                : prev,
            );
          }
        }
        return;
      }
      const focusedTag = (document.activeElement as HTMLElement | null)?.tagName;
      if (current.kind === "video" && focusedTag === "VIDEO") return;
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        event.stopPropagation();
        onChangeIndex(nextGalleryIndex(index, items.length, -1));
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        event.stopPropagation();
        onChangeIndex(nextGalleryIndex(index, items.length, 1));
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [current, items.length, index, isVideo, onChangeIndex, onClose, resetZoom, stepZoom]);

  if (!current) return null;

  const sizeText = formatMediaFileSize(current.size);
  const revealTarget = resolveRevealTarget(current.path, cwd);
  const canRevealInFinder = Boolean(revealTarget && bridge.revealInFinder);
  const canOpenExternally = Boolean(current.path && bridge.openMediaFile);

  const handleOpenExternal = () => {
    if (!current.path || !bridge.openMediaFile) return;
    setOpenError(null);
    void bridge.openMediaFile(current.path).catch((err: unknown) => {
      const message = errorMessageOf(err);
      setOpenError(message);
      showFeedback(message, "error");
    });
  };

  const handleRevealInFinder = () => {
    if (!revealTarget || !bridge.revealInFinder) return;
    setOpenError(null);
    void bridge.revealInFinder(revealTarget.cwd, revealTarget.relPath).catch((err: unknown) => {
      const message = msg("无法在 Finder 中打开：{error}", { error: errorMessageOf(err) });
      setOpenError(message);
      showFeedback(message, "error");
    });
  };

  const handleCopyImage = () => {
    if (isVideo) return;
    void copyImageItemToClipboard(current, resolvedMediaUrl, cwd).then((ok) => {
      if (ok) {
        setCopiedImage(true);
        if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = setTimeout(() => setCopiedImage(false), 1400);
        showFeedback(msg("已复制图片"), "info");
      } else {
        showFeedback(msg("复制图片失败"), "error");
      }
    });
  };

  const handleImageClick = (event: MouseEvent<HTMLImageElement>) => {
    event.stopPropagation();
    if (dragClickGuardRef.current?.consumeBackdropClick()) {
      return;
    }
    // Ignore the second click of a double-click so it doesn't undo the first toggle.
    if (event.detail >= 2) return;
    const viewport = viewportRef.current;
    if (!viewport) return;
    const rect = viewport.getBoundingClientRect();
    const pointerOffsetX = event.clientX - (rect.left + rect.width / 2);
    const pointerOffsetY = event.clientY - (rect.top + rect.height / 2);
    const nextScale = computeClickZoomScale(transform.scale, fitScale);
    setTransform((prev) =>
      nextScale === 1
        ? IDENTITY_TRANSFORM
        : zoomAroundPoint(prev, nextScale, pointerOffsetX, pointerOffsetY, zoomBounds),
    );
  };

  const handleToggleFitOrActual = () => {
    if (scaled) {
      resetZoom();
      return;
    }
    const nextScale = computeClickZoomScale(1, fitScale);
    setTransform((prev) => zoomAroundPoint(prev, nextScale, 0, 0, zoomBounds));
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (isVideo || !zoomed || event.button !== 0) return;
    if ((event.target as HTMLElement | null)?.closest("button")) return;
    event.preventDefault();
    event.stopPropagation();
    dragRef.current = {
      active: true,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: transform.x,
      originY: transform.y,
      moved: false,
    };
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag.active || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved) {
      if (Math.hypot(dx, dy) <= DRAG_CLICK_THRESHOLD_PX) return;
      drag.moved = true;
      setDragging(true);
      event.currentTarget.setPointerCapture?.(event.pointerId);
    }
    setTransform((prev) => ({
      scale: prev.scale,
      x: drag.originX + dx,
      y: drag.originY + dy,
    }));
  };

  const endPointerDrag = (event: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag.active || drag.pointerId !== event.pointerId) return;
    drag.active = false;
    if (drag.moved) {
      dragClickGuardRef.current?.suppressNext();
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    }
    drag.moved = false;
    setDragging(false);
  };

  const handleBackdropClick = (event: MouseEvent<HTMLElement>) => {
    if (dragClickGuardRef.current?.consumeBackdropClick()) {
      return;
    }
    if (event.target === event.currentTarget) {
      onClose();
    }
  };

  return createPortal(
    <div
      ref={dialogRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label={isVideo ? msg("视频预览") : msg("图片预览")}
      onClick={handleBackdropClick}
      className="fixed inset-0 z-50 flex flex-col items-center justify-between bg-black/82 p-5 outline-none backdrop-blur-[3px]"
    >
      {/* Top info & actions bar */}
      <div
        onClick={(event) => event.stopPropagation()}
        className="flex w-full max-w-[1200px] items-center justify-between gap-4"
      >
        <div className="flex min-w-0 items-center gap-2.5 text-[13px] text-white/90">
          <span className="shrink-0 rounded-full bg-white/14 px-2 py-0.5 font-mono text-[11.5px] font-medium text-white">
            {current.label}
          </span>
          {current.name && current.name !== current.label && current.name !== "图片" && (
            <span className="truncate text-white/75" title={current.path ?? current.name}>
              {current.name}
            </span>
          )}
          {sizeText && (
            <span className="shrink-0 font-mono text-[11.5px] text-white/55">{sizeText}</span>
          )}
          {items.length > 1 && (
            <span className="shrink-0 font-mono text-[11.5px] text-white/60">
              {index + 1} / {items.length}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {!isVideo && resolvedMediaUrl && !imageError && (
            <div className="mr-1 flex items-center gap-0.5">
              <button
                type="button"
                onClick={() => stepZoom(1 / ZOOM_STEP)}
                disabled={transform.scale <= zoomBounds.min + 0.001}
                aria-label={msg("缩小")}
                title={msg("缩小")}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-white/75 transition-colors hover:bg-white/15 hover:text-white disabled:opacity-35 disabled:hover:bg-transparent"
              >
                <IconMinus size={15} />
              </button>
              <button
                type="button"
                onClick={handleToggleFitOrActual}
                aria-label={scaled ? msg("重置缩放") : msg("实际大小")}
                title={scaled ? msg("适应窗口") : msg("实际大小")}
                className="inline-flex h-8 min-w-[52px] items-center justify-center rounded-lg px-2 font-mono text-[11.5px] tabular-nums text-white/85 transition-colors hover:bg-white/15 hover:text-white"
              >
                {effectivePercent}%
              </button>
              <button
                type="button"
                onClick={() => stepZoom(ZOOM_STEP)}
                disabled={transform.scale >= zoomBounds.max - 0.001}
                aria-label={msg("放大")}
                title={msg("放大")}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-white/75 transition-colors hover:bg-white/15 hover:text-white disabled:opacity-35 disabled:hover:bg-transparent"
              >
                <IconPlus size={15} />
              </button>
            </div>
          )}

          {!isVideo && (resolvedMediaUrl || current.path || current.data) && (
            <button
              type="button"
              onClick={handleCopyImage}
              aria-label={msg("复制图片")}
              title={copiedImage ? msg("已复制图片") : msg("复制图片")}
              className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors hover:bg-white/15 hover:text-white ${
                copiedImage ? "text-emerald-300" : "text-white/75"
              }`}
            >
              {copiedImage ? <IconCheck size={16} /> : <IconCopy size={15} />}
            </button>
          )}

          {canRevealInFinder && (
            <button
              type="button"
              onClick={handleRevealInFinder}
              aria-label={msg("在 Finder 中显示")}
              title={msg("在 Finder 中显示")}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-white/75 transition-colors hover:bg-white/15 hover:text-white"
            >
              <IconFolder size={16} />
            </button>
          )}

          {canOpenExternally && (
            <button
              type="button"
              onClick={handleOpenExternal}
              aria-label={msg("用系统应用打开")}
              title={msg("用系统应用打开")}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-white/75 transition-colors hover:bg-white/15 hover:text-white"
            >
              <IconJumpToSource size={15} />
            </button>
          )}

          <button
            type="button"
            onClick={onClose}
            aria-label={msg("关闭预览")}
            title={msg("关闭 (Esc)")}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-white/75 transition-colors hover:bg-white/15 hover:text-white"
          >
            <IconX size={18} />
          </button>
        </div>
      </div>

      {/* Main viewport + prev/next arrows */}
      <div
        ref={viewportRef}
        onClick={handleBackdropClick}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={endPointerDrag}
        onPointerCancel={endPointerDrag}
        className={`relative flex min-h-0 w-full flex-1 items-center justify-center overflow-hidden px-12 py-4 ${
          !isVideo && zoomed ? (dragging ? "cursor-grabbing touch-none" : "cursor-grab touch-none") : ""
        }`}
      >
        {items.length > 1 && (
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onChangeIndex(nextGalleryIndex(index, items.length, -1));
            }}
            aria-label={msg("上一个")}
            title={msg("上一个 (←)")}
            className="absolute left-1 z-10 flex h-10 w-10 items-center justify-center rounded-full text-white/75 transition-colors hover:bg-white/15 hover:text-white"
          >
            <IconChevronRight size={22} className="rotate-180" />
          </button>
        )}

        {isVideo ? (
          resolvedMediaUrl && !videoError ? (
            <video
              key={current.id}
              src={resolvedMediaUrl}
              controls
              autoPlay
              playsInline
              onClick={(event) => event.stopPropagation()}
              onError={() => setVideoError(true)}
              className="max-h-[calc(100vh-156px)] max-w-[calc(100vw-136px)] rounded-[10px] bg-black shadow-2xl ring-1 ring-white/12"
            />
          ) : (
            <div
              onClick={(event) => event.stopPropagation()}
              className="flex w-full max-w-[380px] flex-col items-center gap-3 rounded-[14px] bg-zinc-900/95 px-6 py-7 text-center text-white shadow-2xl ring-1 ring-white/12"
            >
              <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-white/10 text-white/85">
                <IconVideo size={22} />
              </span>
              <div className="space-y-1">
                <div className="text-[14px] font-medium text-zinc-100">
                  {mediaLoading
                    ? msg("正在加载视频…")
                    : videoError
                      ? msg("当前格式暂不支持内置播放")
                      : msg("无法加载视频预览")}
                </div>
                {current.name && (
                  <div className="max-w-[320px] truncate font-mono text-[12px] text-white/60">
                    {current.name}
                  </div>
                )}
                {openError && (
                  <div className="text-[12px] text-rose-300">{openError}</div>
                )}
              </div>
              {canOpenExternally && !mediaLoading && (
                <button
                  type="button"
                  onClick={handleOpenExternal}
                  className="mt-1 inline-flex items-center gap-1.5 rounded-lg bg-white/16 px-3.5 py-1.5 text-[13px] font-medium text-zinc-100 ring-1 ring-inset ring-white/20 transition-colors hover:bg-white/22"
                >
                  <IconJumpToSource size={14} />
                  <span>{msg("用系统应用打开")}</span>
                </button>
              )}
            </div>
          )
        ) : resolvedMediaUrl && !imageError ? (
          (() => {
            const crispSvg = Boolean(isSvg && naturalSize && viewportSize.w > 0 && viewportSize.h > 0);
            const imgStyle = crispSvg && naturalSize
              ? {
                  width: Math.max(1, naturalSize.w * fitScale * transform.scale),
                  height: Math.max(1, naturalSize.h * fitScale * transform.scale),
                  transform: `translate3d(${transform.x}px, ${transform.y}px, 0)`,
                }
              : {
                  transform: `translate3d(${transform.x}px, ${transform.y}px, 0) scale(${transform.scale})`,
                  transformOrigin: "center center" as const,
                };
            return (
              <div className="relative flex items-center justify-center">
                {!imageLoaded && (
                  <div
                    aria-label={msg("正在加载图片…")}
                    className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center"
                  >
                    <span className="spinner !h-6 !w-6 !border-white/75 !border-t-transparent" />
                  </div>
                )}
                <img
                  ref={imgRef}
                  key={`${current.id}:${resolvedMediaUrl}`}
                  src={resolvedMediaUrl}
                  alt={current.name ?? current.label}
                  draggable={false}
                  onClick={handleImageClick}
                  onLoad={(event) => {
                    const img = event.currentTarget;
                    setImageLoaded(true);
                    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                      setNaturalSize({ w: img.naturalWidth, h: img.naturalHeight });
                    }
                  }}
                  onError={() => {
                    setImageError(true);
                    setImageLoaded(false);
                  }}
                  style={imgStyle}
                  className={`${
                    crispSvg ? "shrink-0 max-w-none max-h-none" : "max-h-[calc(100vh-156px)] max-w-[calc(100vw-136px)]"
                  } select-none rounded-[10px] object-contain shadow-2xl ring-1 ring-white/12 transition-opacity duration-150 ${
                    imageLoaded ? "opacity-100" : "opacity-0"
                  } ${
                    zoomed
                      ? dragging
                        ? "cursor-grabbing touch-none"
                        : "cursor-grab touch-none"
                      : "cursor-zoom-in"
                  }`}
                />
              </div>
            );
          })()
        ) : (
          <div
            onClick={(event) => event.stopPropagation()}
            className="flex w-full max-w-[380px] flex-col items-center gap-3 rounded-[14px] bg-zinc-900/95 px-6 py-7 text-center text-white shadow-2xl ring-1 ring-white/12"
          >
            <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-white/10 text-white/85">
              <IconImage size={22} />
            </span>
            <div className="space-y-1">
              <div className="text-[14px] font-medium text-zinc-100">
                {mediaLoading
                  ? msg("正在加载图片…")
                  : imageError
                    ? msg("当前图片格式暂不支持内置预览")
                    : msg("无法加载图片预览")}
              </div>
              {current.name && (
                <div className="max-w-[320px] truncate font-mono text-[12px] text-white/60">
                  {current.name}
                </div>
              )}
              {openError && (
                <div className="text-[12px] text-rose-300">{openError}</div>
              )}
            </div>
            {!mediaLoading && (canRevealInFinder || canOpenExternally) && (
              <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
                {canRevealInFinder && (
                  <button
                    type="button"
                    onClick={handleRevealInFinder}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-white/10 px-3.5 py-1.5 text-[13px] font-medium text-zinc-200 ring-1 ring-inset ring-white/12 transition-colors hover:bg-white/16"
                  >
                    <IconFolder size={14} />
                    <span>{msg("在 Finder 中显示")}</span>
                  </button>
                )}
                {canOpenExternally && (
                  <button
                    type="button"
                    onClick={handleOpenExternal}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-white/16 px-3.5 py-1.5 text-[13px] font-medium text-zinc-100 ring-1 ring-inset ring-white/20 transition-colors hover:bg-white/22"
                  >
                    <IconJumpToSource size={14} />
                    <span>{msg("用系统应用打开")}</span>
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {items.length > 1 && (
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onChangeIndex(nextGalleryIndex(index, items.length, 1));
            }}
            aria-label={msg("下一个")}
            title={msg("下一个 (→)")}
            className="absolute right-1 z-10 flex h-10 w-10 items-center justify-center rounded-full text-white/75 transition-colors hover:bg-white/15 hover:text-white"
          >
            <IconChevronRight size={22} />
          </button>
        )}

        {actionFeedback && (
          <div
            role="status"
            onClick={(event) => event.stopPropagation()}
            className={`pointer-events-none absolute bottom-4 left-1/2 z-20 -translate-x-1/2 rounded-full px-3.5 py-1.5 text-[12px] font-medium shadow-lg ring-1 backdrop-blur-[4px] ${
              actionFeedback.tone === "error"
                ? "bg-rose-950/90 text-rose-100 ring-rose-400/30"
                : "bg-zinc-900/90 text-white ring-white/15"
            }`}
          >
            {actionFeedback.text}
          </div>
        )}
      </div>

      {/* Bottom thumbnail filmstrip */}
      {items.length > 1 ? (
        <div
          onClick={(event) => event.stopPropagation()}
          className="flex max-w-full items-center gap-1.5 overflow-x-auto rounded-[12px] bg-black/45 px-2 py-1.5 ring-1 ring-white/10"
        >
          {items.map((item, idx) => {
            const active = idx === index;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onChangeIndex(idx)}
                aria-label={msg("查看{label}", { label: item.label })}
                aria-current={active ? "true" : undefined}
                className={`relative h-10 w-10 shrink-0 overflow-hidden rounded-[7px] transition-all ${
                  active ? "opacity-100 ring-2 ring-zinc-200/85" : "opacity-55 hover:opacity-90"
                }`}
              >
                {item.kind === "video" ? (
                  <VideoThumbnail
                    src={item.previewUrl}
                    path={item.path}
                    alt={item.label}
                    playIconSize={12}
                    className="h-full w-full"
                  />
                ) : (
                  <LightboxThumbnailImage item={item} />
                )}
                {item.index !== undefined && (
                  <span className="pointer-events-none absolute bottom-0.5 right-0.5 rounded-full bg-black/75 px-1 font-mono text-[9px] leading-[13px] text-white">
                    {item.index}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      ) : (
        <div className="h-4" />
      )}
    </div>,
    document.body,
  );
}

export function UserImageLightbox({
  images,
  index,
  onChangeIndex,
  onClose,
}: {
  images: UserImage[];
  index: number;
  onChangeIndex: (next: number) => void;
  onClose: () => void;
}) {
  useUiLanguage();
  const items = useMemo<MediaPreviewItem[]>(
    () =>
      images.map((img, idx) => ({
        id: `${idx}-${img.mediaType}-${img.data.slice(0, 16)}`,
        kind: "image" as const,
        label: msg("图片 {index}", { index: idx + 1 }),
        index: idx + 1,
        mediaType: img.mediaType,
        data: img.data,
      })),
    [images],
  );
  return (
    <MediaLightbox
      items={items}
      index={index}
      onChangeIndex={onChangeIndex}
      onClose={onClose}
    />
  );
}
