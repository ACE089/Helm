import { inlineQuotePreview, parseMarkdownQuotesToSegments, type DraftSegment } from "../chat/composer-model";
import { IconQuote } from "./Icons";

export function UserBubbleContent({
  segments,
  text,
}: {
  segments?: DraftSegment[];
  text: string;
}) {
  const resolved = segments && segments.length > 0 ? segments : parseMarkdownQuotesToSegments(text);
  return (
    <>
      {resolved.map((seg, idx) => {
        if (seg.type === "quote") {
          const next = resolved[idx + 1];
          const needsTrailingSpace =
            Boolean(next) &&
            ((next.type === "text" && !/^[\s\u00A0]/.test(next.text)) ||
              next.type === "quote" ||
              next.type === "mention");
          return (
            <span key={seg.id || idx}>
              <span className="quote-chip align-baseline" title={seg.text}>
                <IconQuote size={11} className="opacity-85" />
                <span className="quote-chip-text">{inlineQuotePreview(seg.text)}</span>
              </span>
              {needsTrailingSpace ? " " : null}
            </span>
          );
        }
        if (seg.type === "mention") {
          return (
            <span key={idx} className="mention-chip" title={seg.path ?? seg.label}>
              @{seg.label}
            </span>
          );
        }
        if (!seg.text) return null;
        return <span key={idx}>{seg.text}</span>;
      })}
    </>
  );
}
