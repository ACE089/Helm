import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useApp } from "../app-store";
import {
  parseImageMentionLabelIndex,
  parseMarkdownQuotesToSegments,
  type DraftSegment,
} from "../chat/composer-model";
import { msg } from "../locale";
import { CodeRefChip } from "./CodeRefChip";
import type { MediaPreviewItem } from "./MediaPreview";
import { QuoteChip } from "./QuoteChip";

interface HoveredMediaPreview {
  item: MediaPreviewItem;
  left: number;
  top: number;
  placement: "above" | "below";
}

function findMediaIndexForMention(
  seg: Extract<DraftSegment, { type: "mention" }>,
  media: readonly MediaPreviewItem[] | undefined,
): number {
  if (!media || media.length === 0) return -1;
  if (seg.kind !== "image" && seg.kind !== "video") return -1;
  const byId = media.findIndex((item) => item.id === seg.attachmentId);
  if (byId >= 0) return byId;
  if (seg.kind === "image") {
    const ordinal = parseImageMentionLabelIndex(seg.label);
    if (ordinal !== null) {
      let seen = 0;
      for (let i = 0; i < media.length; i += 1) {
        if (media[i].kind !== "image") continue;
        seen += 1;
        if (seen === ordinal) return i;
      }
    }
  }
  if (seg.kind === "video") {
    const byLabel = media.findIndex((item) => item.kind === "video" && item.label === seg.label);
    if (byLabel >= 0) return byLabel;
  }
  return -1;
}

export function UserBubbleContent({
  segments,
  text,
  media,
  onPreviewMedia,
  onHoverMedia,
}: {
  segments?: DraftSegment[];
  text: string;
  media?: readonly MediaPreviewItem[];
  onPreviewMedia?: (index: number) => void;
  onHoverMedia?: (id: string | null) => void;
}) {
  const [hoveredPreview, setHoveredPreview] = useState<HoveredMediaPreview | null>(null);

  useEffect(() => {
    if (!hoveredPreview || typeof window === "undefined") return;
    const dismiss = () => setHoveredPreview(null);
    window.addEventListener("scroll", dismiss, true);
    window.addEventListener("resize", dismiss);
    return () => {
      window.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", dismiss);
    };
  }, [hoveredPreview]);

  const showHoverPreview = (anchorEl: HTMLElement, item: MediaPreviewItem) => {
    if (item.kind !== "image" || !item.data || !item.mediaType || typeof window === "undefined") return;
    const rect = anchorEl.getBoundingClientRect();
    const halfWidth = 112;
    const left = Math.max(halfWidth, Math.min(window.innerWidth - halfWidth, rect.left + rect.width / 2));
    const placement = rect.top >= 176 ? "above" : "below";
    const top = placement === "above" ? rect.top - 8 : rect.bottom + 8;
    setHoveredPreview({ item, left, top, placement });
  };

  const clearHover = () => {
    setHoveredPreview(null);
    onHoverMedia?.(null);
  };

  const resolved =
    segments && segments.length > 0
      ? segments
      : parseMarkdownQuotesToSegments(text, media);

  return (
    <>
      {resolved.map((seg, idx) => {
        if (seg.type === "quote") {
          const next = resolved[idx + 1];
          const needsTrailingSpace =
            Boolean(next) &&
            (((next.type === "text" || next.type === "paste") && !/^[\s\u00A0]/.test(next.text)) ||
              next.type === "quote" ||
              next.type === "mention" ||
              next.type === "codeRef");
          return (
            <span key={seg.id || idx}>
              <QuoteChip text={seg.text} title={seg.text} className="align-baseline" />
              {needsTrailingSpace ? " " : null}
            </span>
          );
        }
        if (seg.type === "codeRef") {
          return (
            <CodeRefChip
              key={seg.id || idx}
              codeRefId={seg.id}
              path={seg.path}
              startLine={seg.startLine}
              endLine={seg.endLine}
              onClick={() => {
                void useApp.getState().openFileInWorkbench(seg.path, {
                  line: seg.startLine,
                  endLine: seg.endLine,
                });
              }}
            />
          );
        }
        if (seg.type === "mention") {
          const mediaIndex = findMediaIndexForMention(seg, media);
          const matchedMedia = mediaIndex >= 0 ? media?.[mediaIndex] : undefined;
          const displayText =
            seg.kind === "image" || seg.kind === "video"
              ? seg.label
              : `@${seg.label}`;
          if (matchedMedia && onPreviewMedia) {
            const titleText =
              matchedMedia.name && matchedMedia.name !== matchedMedia.label
                ? msg("{label} · {name}（点击预览）", {
                    label: matchedMedia.label,
                    name: matchedMedia.name,
                  })
                : matchedMedia.kind === "image"
                  ? msg("点击查看大图")
                  : msg("{label}（点击预览）", { label: matchedMedia.label });
            return (
              <button
                key={idx}
                type="button"
                className="mention-chip mention-chip--interactive"
                data-kind={seg.kind}
                title={titleText}
                onClick={(event) => {
                  event.stopPropagation();
                  clearHover();
                  onPreviewMedia(mediaIndex);
                }}
                onMouseEnter={(event) => {
                  onHoverMedia?.(matchedMedia.id);
                  showHoverPreview(event.currentTarget, matchedMedia);
                }}
                onMouseLeave={clearHover}
                onFocus={(event) => {
                  onHoverMedia?.(matchedMedia.id);
                  showHoverPreview(event.currentTarget, matchedMedia);
                }}
                onBlur={clearHover}
              >
                {displayText}
              </button>
            );
          }
          return (
            <span
              key={idx}
              className="mention-chip"
              data-kind={seg.kind}
              title={seg.path ?? seg.label}
            >
              {displayText}
            </span>
          );
        }
        if (!seg.text) return null;
        return <span key={idx}>{seg.text}</span>;
      })}
      {hoveredPreview &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            role="tooltip"
            style={{ left: `${hoveredPreview.left}px`, top: `${hoveredPreview.top}px` }}
            className={`popover-panel pointer-events-none fixed z-50 flex w-max max-w-[224px] -translate-x-1/2 flex-col gap-1.5 rounded-[12px] p-1.5 ${
              hoveredPreview.placement === "above" ? "-translate-y-full" : ""
            }`}
          >
            <img
              src={`data:${hoveredPreview.item.mediaType};base64,${hoveredPreview.item.data}`}
              alt={hoveredPreview.item.label}
              className="continuous-media max-h-[132px] max-w-[204px] rounded-[8px] border border-line bg-canvas object-contain"
            />
            <div className="flex min-w-0 items-center justify-between gap-2 px-1 text-[11px] leading-tight">
              <span className="shrink-0 font-medium text-ink">{hoveredPreview.item.label}</span>
              {hoveredPreview.item.name && hoveredPreview.item.name !== hoveredPreview.item.label && (
                <span className="min-w-0 truncate text-muted">{hoveredPreview.item.name}</span>
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
