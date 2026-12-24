import { useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { countTextLines, pasteChipLabel } from "../chat/composer-model";
import { msg } from "../locale";
import { IconCheck, IconCopy, IconPencil, IconX } from "./Icons";
import { registerPasteText } from "./composer-editor";
import { clampPopoverCenterX, type QuotePopoverAnchor } from "./QuoteChip";

export const PASTE_PREVIEW_MAX_CHARS = 4000;

export function pasteChipIconSvg(size = 11): string {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="8" height="4" x="8" y="2" rx="1" ry="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="M9 12h6"/><path d="M9 16h4"/></svg>`;
}

export function PasteChipIcon({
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
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={classes}
    >
      <rect width="8" height="4" x="8" y="2" rx="1" ry="1" />
      <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
      <path d="M9 12h6" />
      <path d="M9 16h4" />
    </svg>
  );
}

/**
 * Create a lightweight inline `.paste-chip` DOM element for the contentEditable composer.
 * Raw pasted text is stored in the in-memory paste cache rather than DOM attributes so
 * inserting or walking chips stays O(1) even for megabyte-scale pastes.
 */
export function createPasteChipDomElement(
  paste: { id: string; text: string },
  doc: Document = document,
): HTMLSpanElement {
  registerPasteText(paste.id, paste.text);
  const chip = doc.createElement("span");
  chip.contentEditable = "false";
  chip.className = "paste-chip align-baseline";
  chip.dataset.pasteId = paste.id;
  chip.dataset.pasteLines = String(countTextLines(paste.text));
  chip.dataset.pasteChars = String(paste.text.length);
  chip.setAttribute("aria-label", msg("点击展开为原文编辑"));

  const iconWrap = doc.createElement("span");
  iconWrap.className = "inline-flex shrink-0 items-center opacity-75";
  iconWrap.innerHTML = pasteChipIconSvg(11);
  chip.appendChild(iconWrap);

  const labelSpan = doc.createElement("span");
  labelSpan.className = "paste-chip-label";
  labelSpan.textContent = pasteChipLabel(paste.text);
  chip.appendChild(labelSpan);

  return chip;
}

export function PasteChip({
  text,
  pasteId,
  className = "",
  iconSize = 11,
  onMouseEnter,
  onMouseLeave,
}: {
  text: string;
  pasteId?: string;
  className?: string;
  iconSize?: number;
  onMouseEnter?: (event: MouseEvent<HTMLSpanElement>) => void;
  onMouseLeave?: (event: MouseEvent<HTMLSpanElement>) => void;
}) {
  return (
    <span
      data-paste-id={pasteId}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      className={className ? `paste-chip ${className}` : "paste-chip"}
    >
      <span className="inline-flex shrink-0 items-center opacity-75">
        <PasteChipIcon size={iconSize} />
      </span>
      <span className="paste-chip-label">{pasteChipLabel(text)}</span>
    </span>
  );
}

export function PasteHoverPopover({
  text,
  anchor,
  copied,
  onExpand,
  onCopy,
  onRemove,
  onMouseEnter,
  onMouseLeave,
}: {
  text: string;
  anchor: QuotePopoverAnchor;
  copied: boolean;
  onExpand: () => void;
  onCopy: () => void;
  onRemove: () => void;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [measuredWidth, setMeasuredWidth] = useState(0);

  useLayoutEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    setMeasuredWidth(el.offsetWidth);
  }, [text.length, anchor.wrapWidth]);

  const left = clampPopoverCenterX(anchor.centerX, anchor.wrapWidth, measuredWidth);
  const lineCount = countTextLines(text);
  const truncated = text.length > PASTE_PREVIEW_MAX_CHARS;
  const previewText = truncated ? text.slice(0, PASTE_PREVIEW_MAX_CHARS) : text;
  const summary =
    lineCount >= 2
      ? msg("已粘贴 · {lines} 行 · {chars} 字", { lines: lineCount, chars: text.length })
      : msg("已粘贴 · {chars} 字", { chars: text.length });

  return (
    <div
      ref={panelRef}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      style={{ left: `${left}px`, top: `${anchor.top}px` }}
      className="popover-panel absolute z-30 flex w-[min(440px,calc(100%-16px))] -translate-x-1/2 -translate-y-full flex-col gap-1.5 rounded-[10px] p-2.5 text-[12px]"
    >
      <span aria-hidden="true" className="absolute inset-x-0 -bottom-[6px] h-[6px]" />
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-muted">
          <PasteChipIcon size={12.5} className="shrink-0" />
          <span className="truncate font-medium text-ink">{summary}</span>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            aria-label={msg("展开为原文编辑")}
            title={msg("点击展开为原文编辑")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={onExpand}
            className="flex h-6 items-center gap-1 rounded-md px-1.5 text-[11.5px] text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            <IconPencil size={12} />
            <span>{msg("展开编辑")}</span>
          </button>
          <button
            type="button"
            aria-label={msg("复制粘贴内容")}
            title={msg("复制")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={onCopy}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            {copied ? <IconCheck size={13} className="text-ok" /> : <IconCopy size={13} />}
          </button>
          <button
            type="button"
            aria-label={msg("移除粘贴内容")}
            title={msg("移除")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={onRemove}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-danger"
          >
            <IconX size={13} />
          </button>
        </div>
      </div>
      <div className="max-h-[200px] min-w-0 select-text overflow-y-auto rounded-[7px] bg-surface/80 px-2.5 py-2 font-mono text-[11.5px] leading-[1.5] whitespace-pre-wrap break-words text-ink">
        {previewText}
        {truncated && (
          <div className="mt-1.5 border-t border-line pt-1.5 font-sans text-[11px] text-muted">
            {msg("内容较长，点击标签或「展开编辑」查看和修改全部内容")}
          </div>
        )}
      </div>
    </div>
  );
}
