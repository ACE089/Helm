import { parseMarkdownQuotesToSegments, type DraftSegment } from "../chat/composer-model";
import { QuoteChip } from "./QuoteChip";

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
            (((next.type === "text" || next.type === "paste") && !/^[\s\u00A0]/.test(next.text)) ||
              next.type === "quote" ||
              next.type === "mention");
          return (
            <span key={seg.id || idx}>
              <QuoteChip text={seg.text} title={seg.text} className="align-baseline" />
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
