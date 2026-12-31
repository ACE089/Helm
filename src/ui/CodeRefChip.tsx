import { useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { formatCodeRefLabel, formatCodeRefText } from "../chat/composer-model";
import { msg } from "../locale";
import { IconCheck, IconCopy, IconJumpToSource, IconX } from "./Icons";
import { clampPopoverCenterX, type QuotePopoverAnchor } from "./QuoteChip";

export function codeRefChipIconSvg(size = 12): string {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/><path d="m10 13-2 2 2 2"/><path d="m14 17 2-2-2-2"/></svg>`;
}

export function CodeRefChipIcon({
  size = 12,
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
      <path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z" />
      <polyline points="14 2 14 8 20 8" />
      <path d="m10 13-2 2 2 2" />
      <path d="m14 17 2-2-2-2" />
    </svg>
  );
}

export function createCodeRefChipDomElement(
  ref: { id: string; path: string; startLine: number; endLine: number },
  doc: Document = document,
): HTMLSpanElement {
  const { fileName, lineRange } = formatCodeRefLabel(ref.path, ref.startLine, ref.endLine);
  const fullText = formatCodeRefText(ref.path, ref.startLine, ref.endLine);
  const chip = doc.createElement("span");
  chip.contentEditable = "false";
  chip.className = "code-ref-chip";
  chip.dataset.codeRefId = ref.id;
  chip.dataset.codeRefPath = ref.path;
  chip.dataset.codeRefStart = String(ref.startLine);
  chip.dataset.codeRefEnd = String(ref.endLine);
  chip.title = fullText;

  const iconWrap = doc.createElement("span");
  iconWrap.className = "inline-flex shrink-0 items-center opacity-80";
  iconWrap.innerHTML = codeRefChipIconSvg(12);
  chip.appendChild(iconWrap);

  const nameSpan = doc.createElement("span");
  nameSpan.className = "code-ref-chip-name";
  nameSpan.textContent = fileName;
  chip.appendChild(nameSpan);

  const lineSpan = doc.createElement("span");
  lineSpan.className = "code-ref-chip-lines";
  lineSpan.textContent = `:${lineRange}`;
  chip.appendChild(lineSpan);

  return chip;
}

export function CodeRefChip({
  path,
  startLine,
  endLine,
  codeRefId,
  className = "",
  iconSize = 12,
  onClick,
  onMouseEnter,
  onMouseLeave,
}: {
  path: string;
  startLine: number;
  endLine: number;
  codeRefId?: string;
  className?: string;
  iconSize?: number;
  onClick?: () => void;
  onMouseEnter?: (event: MouseEvent<HTMLSpanElement>) => void;
  onMouseLeave?: (event: MouseEvent<HTMLSpanElement>) => void;
}) {
  const { fileName, lineRange } = formatCodeRefLabel(path, startLine, endLine);
  const fullText = formatCodeRefText(path, startLine, endLine);
  const baseClass = onClick
    ? `code-ref-chip code-ref-chip--interactive ${className}`.trim()
    : `code-ref-chip ${className}`.trim();

  return (
    <span
      data-code-ref-id={codeRefId}
      data-code-ref-path={path}
      data-code-ref-start={startLine}
      data-code-ref-end={endLine}
      title={fullText}
      role={onClick ? "button" : undefined}
      tabIndex={onClick ? 0 : undefined}
      onClick={onClick}
      onKeyDown={
        onClick
          ? (event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                onClick();
              }
            }
          : undefined
      }
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      className={baseClass}
    >
      <span className="inline-flex shrink-0 items-center opacity-80">
        <CodeRefChipIcon size={iconSize} />
      </span>
      <span className="code-ref-chip-name">{fileName}</span>
      <span className="code-ref-chip-lines">:{lineRange}</span>
    </span>
  );
}

export function CodeRefHoverPopover({
  path,
  startLine,
  endLine,
  anchor,
  copied,
  onOpen,
  onCopy,
  onRemove,
  onMouseEnter,
  onMouseLeave,
}: {
  path: string;
  startLine: number;
  endLine: number;
  anchor: QuotePopoverAnchor;
  copied: boolean;
  onOpen?: () => void;
  onCopy: () => void;
  onRemove?: () => void;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [measuredWidth, setMeasuredWidth] = useState(0);
  const fullText = formatCodeRefText(path, startLine, endLine);

  useLayoutEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    setMeasuredWidth(el.offsetWidth);
  }, [fullText, anchor.wrapWidth]);

  const left = clampPopoverCenterX(anchor.centerX, anchor.wrapWidth, measuredWidth);

  return (
    <div
      ref={panelRef}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      style={{ left: `${left}px`, top: `${anchor.top}px` }}
      className="popover-panel absolute z-30 flex w-max max-w-[min(440px,calc(100%-16px))] -translate-x-1/2 -translate-y-full items-center gap-2 rounded-[10px] px-2.5 py-1.5 text-[12px]"
    >
      <span aria-hidden="true" className="absolute inset-x-0 -bottom-[6px] h-[6px]" />
      <span className="shrink-0 text-blue">
        <CodeRefChipIcon size={13} />
      </span>
      <span
        className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-ink"
        title={fullText}
      >
        {fullText}
      </span>
      <div className="flex shrink-0 items-center gap-0.5">
        {onOpen && (
          <button
            type="button"
            aria-label={msg("跳转到代码位置")}
            title={msg("跳转到代码位置")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={onOpen}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            <IconJumpToSource size={12.5} />
          </button>
        )}
        <button
          type="button"
          aria-label={msg("复制代码位置")}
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
            aria-label={msg("移除代码引用")}
            title={msg("移除")}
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
