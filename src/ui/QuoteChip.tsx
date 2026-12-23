import { useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { splitQuotePreview } from "../chat/composer-model";
import { msg } from "../locale";
import { IconCheck, IconCopy, IconX } from "./Icons";

export const QUOTE_CHIP_ICON_PATH =
  "M10 7H6a3 3 0 0 0-3 3v3a2 2 0 0 0 2 2h3v1a2 2 0 0 1-2 2H5a1 1 0 1 0 0 2h1a4 4 0 0 0 4-4V7Zm11 0h-4a3 3 0 0 0-3 3v3a2 2 0 0 0 2 2h3v1a2 2 0 0 1-2 2h-1a1 1 0 1 0 0 2h1a4 4 0 0 0 4-4V7Z";

export const QUOTE_POPOVER_EDGE_PADDING = 8;
export const QUOTE_POPOVER_VERTICAL_GAP = 6;

export interface QuotePopoverAnchor {
  centerX: number;
  top: number;
  wrapWidth: number;
}

export function quoteChipIconSvg(size = 11): string {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="${QUOTE_CHIP_ICON_PATH}"/></svg>`;
}

export function QuoteChipIcon({
  size = 11,
  className = "",
}: {
  size?: number;
  className?: string;
}) {
  const classes = !className
    ? "shrink-0"
    : className.split(/\s+/).includes("shrink-0")
      ? className
      : `shrink-0 ${className}`;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      className={classes}
    >
      <path d={QUOTE_CHIP_ICON_PATH} />
    </svg>
  );
}

export function QuotePreviewText({ text }: { text: string }) {
  const { start, end } = splitQuotePreview(text);
  return (
    <span className="quote-chip-text">
      <span className="quote-chip-start">{start}</span>
      {end ? <span className="quote-chip-end">{end}</span> : null}
    </span>
  );
}

export function createQuoteChipDomElement(
  quote: { id: string; text: string },
  doc: Document = document,
): HTMLSpanElement {
  const chip = doc.createElement("span");
  chip.contentEditable = "false";
  chip.className = "quote-chip align-baseline";
  chip.dataset.quoteId = quote.id;
  chip.dataset.quoteText = quote.text;

  const iconWrap = doc.createElement("span");
  iconWrap.className = "inline-flex shrink-0 items-center opacity-85";
  iconWrap.innerHTML = quoteChipIconSvg(11);
  chip.appendChild(iconWrap);

  const { start, end } = splitQuotePreview(quote.text);
  const textSpan = doc.createElement("span");
  textSpan.className = "quote-chip-text";

  const startSpan = doc.createElement("span");
  startSpan.className = "quote-chip-start";
  startSpan.textContent = start;
  textSpan.appendChild(startSpan);

  if (end) {
    const endSpan = doc.createElement("span");
    endSpan.className = "quote-chip-end";
    endSpan.textContent = end;
    textSpan.appendChild(endSpan);
  }

  chip.appendChild(textSpan);
  return chip;
}

export function QuoteChip({
  text,
  quoteId,
  title,
  className = "",
  iconSize = 11,
  onMouseEnter,
  onMouseLeave,
}: {
  text: string;
  quoteId?: string;
  title?: string;
  className?: string;
  iconSize?: number;
  onMouseEnter?: (event: MouseEvent<HTMLSpanElement>) => void;
  onMouseLeave?: (event: MouseEvent<HTMLSpanElement>) => void;
}) {
  return (
    <span
      data-quote-id={quoteId}
      title={title}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      className={className ? `quote-chip ${className}` : "quote-chip"}
    >
      <span className="inline-flex shrink-0 items-center opacity-85">
        <QuoteChipIcon size={iconSize} />
      </span>
      <QuotePreviewText text={text} />
    </span>
  );
}

export function computeQuotePopoverAnchor(
  chipRect: { left: number; top: number; width: number },
  wrapRect: { left: number; top: number; width: number },
): QuotePopoverAnchor {
  return {
    centerX: chipRect.left - wrapRect.left + chipRect.width / 2,
    top: chipRect.top - wrapRect.top - QUOTE_POPOVER_VERTICAL_GAP,
    wrapWidth: wrapRect.width,
  };
}

export function clampPopoverCenterX(
  centerX: number,
  wrapWidth: number,
  popoverWidth: number,
  edgePadding = QUOTE_POPOVER_EDGE_PADDING,
): number {
  if (wrapWidth <= 0) return centerX;
  const usable = Math.max(0, wrapWidth - edgePadding * 2);
  if (popoverWidth <= 0) {
    const fallbackHalf = Math.min(120, usable / 2);
    return Math.max(
      edgePadding + fallbackHalf,
      Math.min(wrapWidth - edgePadding - fallbackHalf, centerX),
    );
  }
  if (popoverWidth >= usable) {
    return wrapWidth / 2;
  }
  const half = popoverWidth / 2;
  return Math.max(edgePadding + half, Math.min(wrapWidth - edgePadding - half, centerX));
}

export function QuoteHoverPopover({
  text,
  anchor,
  copied,
  onCopy,
  onRemove,
  onMouseEnter,
  onMouseLeave,
}: {
  text: string;
  anchor: QuotePopoverAnchor;
  copied: boolean;
  onCopy: () => void;
  onRemove?: () => void;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [measuredWidth, setMeasuredWidth] = useState(0);

  useLayoutEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    setMeasuredWidth(el.offsetWidth);
  }, [text, anchor.wrapWidth]);

  const left = clampPopoverCenterX(anchor.centerX, anchor.wrapWidth, measuredWidth);

  return (
    <div
      ref={panelRef}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      style={{ left: `${left}px`, top: `${anchor.top}px` }}
      className="popover-panel absolute z-30 flex w-max max-w-[min(420px,calc(100%-16px))] -translate-x-1/2 -translate-y-full items-start gap-2 rounded-[10px] px-2.5 py-1.5 text-[12px]"
    >
      <span aria-hidden="true" className="absolute inset-x-0 -bottom-[6px] h-[6px]" />
      <span className="mt-0.5 shrink-0 text-muted">
        <QuoteChipIcon size={12.5} />
      </span>
      <span className="max-h-[180px] min-w-0 flex-1 select-text overflow-y-auto whitespace-pre-wrap break-words leading-[1.5] text-ink">
        {text}
      </span>
      <div className="flex shrink-0 items-center gap-0.5">
        <button
          type="button"
          aria-label={msg("复制引用内容")}
          title={msg("复制")}
          onMouseDown={(e) => e.preventDefault()}
          onClick={onCopy}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
        >
          {copied ? <IconCheck size={13} className="text-ok" /> : <IconCopy size={13} />}
        </button>
        {onRemove && (
          <button
            type="button"
            aria-label={msg("移除引用")}
            title={msg("移除引用")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={onRemove}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-danger"
          >
            <IconX size={13} />
          </button>
        )}
      </div>
    </div>
  );
}
