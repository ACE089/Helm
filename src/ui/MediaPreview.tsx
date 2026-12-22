import { useEffect, useState, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { bridge } from "../bridge";
import { msg, useUiLanguage } from "../locale";
import { IconChevronRight, IconJumpToSource, IconVideo, IconX } from "./Icons";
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
}

const resolvedVideoUrlCache = new Map<string, Promise<string | null>>();

export function resetResolvedVideoUrlCacheForTests(): void {
  resolvedVideoUrlCache.clear();
}

export function resolveVideoUrlForPath(path: string): Promise<string | null> {
  const existing = resolvedVideoUrlCache.get(path);
  if (existing) return existing;
  if (!bridge?.registerMediaFile) {
    return Promise.resolve(null);
  }
  const promise = bridge
    .registerMediaFile(path)
    .then((media) => media.url || null)
    .catch(() => {
      resolvedVideoUrlCache.delete(path);
      return null;
    });
  resolvedVideoUrlCache.set(path, promise);
  return promise;
}

/** Append a tiny timestamp fragment so WebKit/Chromium paints the first video frame at rest. */
export function videoFrameSrc(url: string): string {
  if (!url) return "";
  return url.includes("#") ? url : `${url}#t=0.001`;
}

function formatMediaFileSize(bytes?: number): string | null {
  if (!bytes || bytes <= 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function useResolvedVideoSrc(src?: string, path?: string): {
  url: string | null;
  loading: boolean;
} {
  const [resolved, setResolved] = useState<string | null>(src ?? null);
  const [loading, setLoading] = useState(!src && Boolean(path));

  useEffect(() => {
    if (src) {
      setResolved(src);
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
    void resolveVideoUrlForPath(path).then((url) => {
      if (cancelled) return;
      setResolved(url);
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [src, path]);

  return { url: resolved, loading };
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
  const { url } = useResolvedVideoSrc(src, path);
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

export function MediaLightbox({
  items,
  index,
  onChangeIndex,
  onClose,
}: {
  items: MediaPreviewItem[];
  index: number;
  onChangeIndex: (next: number) => void;
  onClose: () => void;
}) {
  useUiLanguage();
  const current = items[index] ?? null;
  const isVideo = current?.kind === "video";
  const { url: resolvedVideoUrl, loading: videoLoading } = useResolvedVideoSrc(
    isVideo ? current.previewUrl : undefined,
    isVideo ? current.path : undefined,
  );
  const [videoError, setVideoError] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);

  useEffect(() => {
    setVideoError(false);
    setOpenError(null);
  }, [current?.id, resolvedVideoUrl]);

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
      if (items.length <= 1) return;
      const focusedTag = (document.activeElement as HTMLElement | null)?.tagName;
      if (current.kind === "video" && focusedTag === "VIDEO") return;
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        event.stopPropagation();
        onChangeIndex((index - 1 + items.length) % items.length);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        event.stopPropagation();
        onChangeIndex((index + 1) % items.length);
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [current, items.length, index, onChangeIndex, onClose]);

  if (!current) return null;

  const sizeText = formatMediaFileSize(current.size);
  const canOpenExternally = Boolean(isVideo && current.path && bridge.openMediaFile);
  const handleOpenExternal = () => {
    if (!current.path || !bridge.openMediaFile) return;
    setOpenError(null);
    void bridge.openMediaFile(current.path).catch((err: { message?: string } | unknown) => {
      const message =
        err && typeof err === "object" && "message" in err
          ? String((err as { message: unknown }).message)
          : String(err);
      setOpenError(message);
    });
  };

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={isVideo ? msg("视频预览") : msg("图片预览")}
      onClick={onClose}
      className="fixed inset-0 z-50 flex flex-col items-center justify-between bg-black/82 p-5 backdrop-blur-[3px]"
    >
      {/* Top info & actions bar */}
      <div
        onClick={(event) => event.stopPropagation()}
        className="flex w-full max-w-[1100px] items-center justify-between gap-4"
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

        <div className="flex shrink-0 items-center gap-1.5">
          {canOpenExternally && (
            <button
              type="button"
              onClick={handleOpenExternal}
              title={msg("用系统应用打开")}
              className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12px] text-white/80 transition-colors hover:bg-white/15 hover:text-white"
            >
              <IconJumpToSource size={14} />
              <span>{msg("用系统应用打开")}</span>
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
      <div className="relative flex min-h-0 w-full flex-1 items-center justify-center px-12 py-4">
        {items.length > 1 && (
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onChangeIndex((index - 1 + items.length) % items.length);
            }}
            aria-label={msg("上一个")}
            title={msg("上一个 (←)")}
            className="absolute left-1 flex h-10 w-10 items-center justify-center rounded-full text-white/75 transition-colors hover:bg-white/15 hover:text-white"
          >
            <IconChevronRight size={22} className="rotate-180" />
          </button>
        )}

        {isVideo ? (
          resolvedVideoUrl && !videoError ? (
            <video
              key={current.id}
              src={resolvedVideoUrl}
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
                <div className="text-[14px] font-medium text-white">
                  {videoLoading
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
              {canOpenExternally && !videoLoading && (
                <button
                  type="button"
                  onClick={handleOpenExternal}
                  className="mt-1 inline-flex items-center gap-1.5 rounded-lg bg-white px-3.5 py-1.5 text-[13px] font-medium text-zinc-950 transition-opacity hover:opacity-90"
                >
                  <IconJumpToSource size={14} />
                  <span>{msg("用系统应用打开")}</span>
                </button>
              )}
            </div>
          )
        ) : (
          <img
            src={`data:${current.mediaType};base64,${current.data}`}
            alt={current.label}
            draggable={false}
            onClick={(event) => event.stopPropagation()}
            className="max-h-[calc(100vh-156px)] max-w-[calc(100vw-136px)] select-none rounded-[10px] object-contain shadow-2xl ring-1 ring-white/12"
          />
        )}

        {items.length > 1 && (
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onChangeIndex((index + 1) % items.length);
            }}
            aria-label={msg("下一个")}
            title={msg("下一个 (→)")}
            className="absolute right-1 flex h-10 w-10 items-center justify-center rounded-full text-white/75 transition-colors hover:bg-white/15 hover:text-white"
          >
            <IconChevronRight size={22} />
          </button>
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
                  active ? "opacity-100 ring-2 ring-white" : "opacity-55 hover:opacity-90"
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
                  <img
                    src={`data:${item.mediaType};base64,${item.data}`}
                    alt={item.label}
                    draggable={false}
                    className="h-full w-full object-cover"
                  />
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
