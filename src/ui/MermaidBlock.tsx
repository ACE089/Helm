import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { msg, useUiLanguage } from "../locale";
import { IconCheck, IconCopy, IconDiagram, IconMaximize, IconMinus, IconPlus } from "./Icons";
import { imageDataUrl, MediaLightbox } from "./MediaPreview";
import {
  getDiagramSurfaceColor,
  renderDiagram,
  type Diagram,
  type DiagramTheme,
} from "./mermaid";
import { renderSvgDiagram, renderTextBoxDiagram } from "./text-diagram";

export const INLINE_MIN_ZOOM = 0.25;
export const INLINE_MAX_ZOOM = 4;
export const INLINE_ZOOM_STEP = 1.25;
export const INLINE_CANVAS_PAD = 16;

const DRAG_THRESHOLD_PX = 4;
const ZOOM_EPSILON = 0.01;
const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

export function clampInlineZoom(scale: number): number {
  if (!Number.isFinite(scale) || scale <= 0) return 1;
  return Math.min(INLINE_MAX_ZOOM, Math.max(INLINE_MIN_ZOOM, scale));
}

export function computeInlineFitZoom(
  diagramWidth: number,
  diagramHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  padding = INLINE_CANVAS_PAD,
): number {
  const availW = viewportWidth - padding * 2;
  const availH = viewportHeight - padding * 2;
  if (diagramWidth <= 0 || diagramHeight <= 0 || availW <= 0 || availH <= 0) return 1;
  const ratio = Math.min(availW / diagramWidth, availH / diagramHeight, 1);
  return clampInlineZoom(ratio);
}

export function computeInlineZoomScroll(params: {
  diagramWidth: number;
  diagramHeight: number;
  prevZoom: number;
  nextZoom: number;
  scrollLeft: number;
  scrollTop: number;
  clientWidth: number;
  clientHeight: number;
  anchorX: number;
  anchorY: number;
  padding?: number;
}): { scrollLeft: number; scrollTop: number } {
  const {
    diagramWidth,
    diagramHeight,
    prevZoom,
    nextZoom,
    scrollLeft,
    scrollTop,
    clientWidth,
    clientHeight,
    anchorX,
    anchorY,
    padding = INLINE_CANVAS_PAD,
  } = params;
  const safePrev = prevZoom > 0 ? prevZoom : 1;
  const safeNext = clampInlineZoom(nextZoom);

  const prevTotalW = diagramWidth * safePrev + padding * 2;
  const prevTotalH = diagramHeight * safePrev + padding * 2;
  const prevImgLeft = Math.max(0, (clientWidth - prevTotalW) / 2) + padding;
  const prevImgTop = Math.max(0, (clientHeight - prevTotalH) / 2) + padding;

  const u = (scrollLeft + anchorX - prevImgLeft) / safePrev;
  const v = (scrollTop + anchorY - prevImgTop) / safePrev;

  const nextTotalW = diagramWidth * safeNext + padding * 2;
  const nextTotalH = diagramHeight * safeNext + padding * 2;
  const nextImgLeft = Math.max(0, (clientWidth - nextTotalW) / 2) + padding;
  const nextImgTop = Math.max(0, (clientHeight - nextTotalH) / 2) + padding;

  const maxScrollLeft = Math.max(0, nextTotalW - clientWidth);
  const maxScrollTop = Math.max(0, nextTotalH - clientHeight);
  return {
    scrollLeft: Math.min(maxScrollLeft, Math.max(0, nextImgLeft + u * safeNext - anchorX)),
    scrollTop: Math.min(maxScrollTop, Math.max(0, nextImgTop + v * safeNext - anchorY)),
  };
}

function readDocumentTheme(): DiagramTheme {
  return typeof document !== "undefined" &&
    document.documentElement.getAttribute("data-theme") === "dark"
    ? "dark"
    : "light";
}

function useDocumentTheme(): DiagramTheme {
  const [theme, setTheme] = useState<DiagramTheme>(readDocumentTheme);
  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    setTheme(readDocumentTheme());
    const observer = new MutationObserver(() => setTheme(readDocumentTheme()));
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => observer.disconnect();
  }, []);
  return theme;
}

interface DiagramCardProps {
  title: string;
  alt: string;
  diagram: Diagram | null | undefined;
  theme: DiagramTheme;
  source: ReactNode;
  copied: boolean;
  onCopy: () => void;
  onImageError?: () => void;
}

export function DiagramCard({
  title,
  alt,
  diagram,
  theme,
  source,
  copied,
  onCopy,
  onImageError,
}: DiagramCardProps) {
  useUiLanguage();
  const [showSource, setShowSource] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [scale, setScale] = useState(1);
  const [dragging, setDragging] = useState(false);
  const [viewportSize, setViewportSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [imgFailed, setImgFailed] = useState(false);

  const viewportRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLDivElement>(null);
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  const activeDiagram = imgFailed ? null : diagram;
  const diagramRef = useRef(activeDiagram);
  diagramRef.current = activeDiagram;
  const pendingScrollRef = useRef<{ scrollLeft: number; scrollTop: number } | null>(null);
  const suppressClickRef = useRef(false);
  const dragRef = useRef<{
    active: boolean;
    pointerId: number;
    startX: number;
    startY: number;
    startScrollLeft: number;
    startScrollTop: number;
    moved: boolean;
  }>({
    active: false,
    pointerId: -1,
    startX: 0,
    startY: 0,
    startScrollLeft: 0,
    startScrollTop: 0,
    moved: false,
  });

  useEffect(() => {
    setImgFailed(false);
  }, [diagram?.image.data]);

  const preview = Boolean(activeDiagram && !showSource);

  useIsomorphicLayoutEffect(() => {
    const el = viewportRef.current;
    if (!preview || !el) return;
    const measure = () => {
      const nextW = el.clientWidth;
      const nextH = el.clientHeight;
      setViewportSize((prev) =>
        Math.abs(prev.w - nextW) > 1 || Math.abs(prev.h - nextH) > 1
          ? { w: nextW, h: nextH }
          : prev,
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [preview, activeDiagram?.width, activeDiagram?.height]);

  // Apply focal scroll offset synchronously right after React commits the zoomed size.
  useIsomorphicLayoutEffect(() => {
    const pending = pendingScrollRef.current;
    const viewport = viewportRef.current;
    if (!pending || !viewport) return;
    pendingScrollRef.current = null;
    viewport.scrollLeft = pending.scrollLeft;
    viewport.scrollTop = pending.scrollTop;
  }, [scale]);

  const applyZoom = useCallback((nextRaw: number, anchor?: { x: number; y: number }) => {
    const next = clampInlineZoom(nextRaw);
    const prev = scaleRef.current;
    if (Math.abs(next - prev) < 0.001) return;
    const viewport = viewportRef.current;
    const current = diagramRef.current;
    if (viewport && current) {
      pendingScrollRef.current = computeInlineZoomScroll({
        diagramWidth: current.width,
        diagramHeight: current.height,
        prevZoom: prev,
        nextZoom: next,
        scrollLeft: viewport.scrollLeft,
        scrollTop: viewport.scrollTop,
        clientWidth: viewport.clientWidth,
        clientHeight: viewport.clientHeight,
        anchorX: anchor ? anchor.x : viewport.clientWidth / 2,
        anchorY: anchor ? anchor.y : viewport.clientHeight / 2,
      });
    }
    setScale(next);
  }, []);

  // Intercept trackpad pinch (ctrlKey) and Cmd/Ctrl + wheel for cursor-focused inline zoom,
  // while leaving normal 2D trackpad scrolling untouched for horizontal & vertical panning.
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!preview || !viewport) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      event.stopPropagation();
      const rect = viewport.getBoundingClientRect();
      const sensitivity = event.ctrlKey ? 0.01 : 0.0025;
      const factor = Math.exp(-Math.max(-240, Math.min(240, event.deltaY)) * sensitivity);
      if (!Number.isFinite(factor) || factor <= 0 || Math.abs(factor - 1) < 0.001) return;
      applyZoom(scaleRef.current * factor, {
        x: event.clientX - rect.left,
        y: event.clientY - rect.top,
      });
    };
    viewport.addEventListener("wheel", onWheel, { passive: false });
    return () => viewport.removeEventListener("wheel", onWheel);
  }, [preview, applyZoom]);

  const scaledWidth = activeDiagram ? Math.max(1, Math.round(activeDiagram.width * scale)) : 0;
  const scaledHeight = activeDiagram ? Math.max(1, Math.round(activeDiagram.height * scale)) : 0;
  const fitZoom = activeDiagram
    ? computeInlineFitZoom(activeDiagram.width, activeDiagram.height, viewportSize.w, viewportSize.h)
    : 1;
  const canPan = Boolean(
    activeDiagram &&
      viewportSize.w > 0 &&
      viewportSize.h > 0 &&
      (scaledWidth + INLINE_CANVAS_PAD * 2 > viewportSize.w + 1 ||
        scaledHeight + INLINE_CANVAS_PAD * 2 > viewportSize.h + 1),
  );
  const isAtDefault = Math.abs(scale - 1) <= ZOOM_EPSILON;
  const canToggleFit = !isAtDefault || fitZoom < 1 - ZOOM_EPSILON;

  const lightboxItems = useMemo(
    () => (activeDiagram ? [{ ...activeDiagram.image, label: title }] : []),
    [activeDiagram, title],
  );

  const handleToggleScale = () => {
    if (!isAtDefault) {
      applyZoom(1);
    } else if (fitZoom < 1 - ZOOM_EPSILON) {
      applyZoom(fitZoom);
    }
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!canPan || event.button !== 0) return;
    const viewport = viewportRef.current;
    if (!viewport) return;
    const rect = viewport.getBoundingClientRect();
    // Never hijack clicks on native horizontal or vertical scrollbars.
    if (
      event.clientX - rect.left >= viewport.clientWidth ||
      event.clientY - rect.top >= viewport.clientHeight
    ) {
      return;
    }
    suppressClickRef.current = false;
    dragRef.current = {
      active: true,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startScrollLeft: viewport.scrollLeft,
      startScrollTop: viewport.scrollTop,
      moved: false,
    };
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const viewport = viewportRef.current;
    if (!drag.active || drag.pointerId !== event.pointerId || !viewport) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved) {
      if (Math.hypot(dx, dy) <= DRAG_THRESHOLD_PX) return;
      drag.moved = true;
      setDragging(true);
      event.currentTarget.setPointerCapture?.(event.pointerId);
    }
    viewport.scrollLeft = drag.startScrollLeft - dx;
    viewport.scrollTop = drag.startScrollTop - dy;
  };

  const endPointerDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag.active || drag.pointerId !== event.pointerId) return;
    drag.active = false;
    if (drag.moved) {
      suppressClickRef.current = true;
      event.currentTarget.releasePointerCapture?.(event.pointerId);
      setTimeout(() => { suppressClickRef.current = false; }, 0);
    }
    drag.moved = false;
    setDragging(false);
  };

  const handleDiagramClick = (event: MouseEvent<HTMLDivElement>) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    event.stopPropagation();
    setLightboxOpen(true);
  };

  const handleDiagramKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      setLightboxOpen(true);
    }
  };

  const surfaceColor = getDiagramSurfaceColor(activeDiagram?.theme ?? theme);
  const action =
    "inline-flex h-7 items-center justify-center rounded-md px-1.5 text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-35 disabled:hover:bg-transparent";
  const iconAction =
    "inline-flex h-7 w-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-35 disabled:hover:bg-transparent";

  return (
    <div className="my-3 min-w-0 max-w-full overflow-hidden rounded-[12px] border border-line bg-code-block">
      <div className="flex min-h-10 items-center gap-1 border-b border-line px-2 text-ui-xs text-muted">
        <IconDiagram size={14} className="ml-1 shrink-0" />
        <span className="mr-auto truncate font-medium">{title}</span>
        {activeDiagram === undefined && <span className="spinner !h-3 !w-3" />}
        {activeDiagram === null && <span className="truncate">{msg("图表无法预览，已显示源码")}</span>}
        {preview && (
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              onClick={() => applyZoom(scale / INLINE_ZOOM_STEP)}
              disabled={scale <= INLINE_MIN_ZOOM + 0.001}
              className={iconAction}
              aria-label={msg("缩小")}
              title={msg("缩小")}
            >
              <IconMinus size={13} />
            </button>
            <button
              type="button"
              onClick={handleToggleScale}
              disabled={!canToggleFit}
              className={`${action} min-w-[44px] font-mono tabular-nums`}
              aria-label={isAtDefault ? msg("适应窗口") : msg("重置缩放")}
              title={isAtDefault ? msg("适应窗口") : msg("重置缩放")}
            >
              {Math.round(scale * 100)}%
            </button>
            <button
              type="button"
              onClick={() => applyZoom(scale * INLINE_ZOOM_STEP)}
              disabled={scale >= INLINE_MAX_ZOOM - 0.001}
              className={iconAction}
              aria-label={msg("放大")}
              title={msg("放大")}
            >
              <IconPlus size={13} />
            </button>
            <span aria-hidden="true" className="mx-1 h-3.5 w-px bg-line" />
          </div>
        )}
        {activeDiagram && (
          <button type="button" onClick={() => setShowSource(!showSource)} className={action}>
            {showSource ? msg("预览") : msg("查看源码")}
          </button>
        )}
        <button
          type="button"
          className={iconAction}
          onClick={onCopy}
          aria-label={msg("复制源码")}
          title={copied ? msg("已复制") : msg("复制源码")}
        >
          {copied ? <IconCheck size={14} className="text-ok" /> : <IconCopy size={14} />}
        </button>
        {preview && (
          <button
            type="button"
            className={iconAction}
            onClick={() => setLightboxOpen(true)}
            aria-label={msg("全屏查看")}
            title={msg("全屏查看")}
          >
            <IconMaximize size={14} />
          </button>
        )}
      </div>
      {preview && activeDiagram ? (
        <div
          ref={viewportRef}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={endPointerDrag}
          onPointerCancel={endPointerDrag}
          style={{ backgroundColor: surfaceColor }}
          className={`flex max-h-[min(65vh,640px)] w-full overflow-auto overscroll-x-contain ${
            canPan ? (dragging ? "cursor-grabbing select-none" : "cursor-grab") : ""
          }`}
        >
          <div
            ref={triggerRef}
            role="button"
            tabIndex={0}
            onClick={handleDiagramClick}
            onKeyDown={handleDiagramKeyDown}
            aria-label={msg("点击查看大图")}
            title={msg("点击查看大图")}
            style={{ padding: INLINE_CANVAS_PAD }}
            className={`m-auto shrink-0 outline-none focus-visible:ring-2 focus-visible:ring-blue/60 ${
              canPan ? (dragging ? "cursor-grabbing" : "cursor-grab") : "cursor-zoom-in"
            }`}
          >
            <img
              className="block max-w-none select-none"
              style={{ width: scaledWidth, height: scaledHeight }}
              src={imageDataUrl(activeDiagram.image)!}
              alt={alt}
              draggable={false}
              onError={() => {
                setImgFailed(true);
                onImageError?.();
              }}
            />
          </div>
        </div>
      ) : source}
      {lightboxOpen && lightboxItems.length > 0 && (
        <MediaLightbox
          items={lightboxItems}
          index={0}
          onChangeIndex={() => {}}
          onClose={() => setLightboxOpen(false)}
          returnFocusTo={triggerRef.current}
        />
      )}
    </div>
  );
}

interface SourceDiagramBlockProps {
  text: string;
  source: ReactNode;
  onCopy: () => void;
  copied: boolean;
}

export function MermaidBlock({ text, source, onCopy, copied }: SourceDiagramBlockProps) {
  useUiLanguage();
  const theme = useDocumentTheme();
  const [diagram, setDiagram] = useState<Diagram | null>();

  useEffect(() => {
    let disposed = false;
    void renderDiagram(text, theme).then(
      (value) => { if (!disposed) setDiagram(value); },
      () => { if (!disposed) setDiagram(null); },
    );
    return () => { disposed = true; };
  }, [text, theme]);

  return (
    <DiagramCard
      title="Mermaid"
      alt={msg("Mermaid 图表")}
      diagram={diagram}
      theme={theme}
      source={source}
      copied={copied}
      onCopy={onCopy}
      onImageError={() => setDiagram(null)}
    />
  );
}

export function TextDiagramBlock({ text, source, onCopy, copied }: SourceDiagramBlockProps) {
  useUiLanguage();
  const theme = useDocumentTheme();
  const diagram = useMemo(() => renderTextBoxDiagram(text, theme), [text, theme]);

  return (
    <DiagramCard
      title={msg("图表")}
      alt={msg("图表")}
      diagram={diagram}
      theme={theme}
      source={source}
      copied={copied}
      onCopy={onCopy}
    />
  );
}

export function SvgDiagramBlock({ text, source, onCopy, copied }: SourceDiagramBlockProps) {
  useUiLanguage();
  const theme = useDocumentTheme();
  const diagram = useMemo(() => renderSvgDiagram(text, theme), [text, theme]);

  return (
    <DiagramCard
      title="SVG"
      alt={msg("SVG 图表")}
      diagram={diagram}
      theme={theme}
      source={source}
      copied={copied}
      onCopy={onCopy}
    />
  );
}
