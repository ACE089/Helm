import { useApp } from "../app-store";
import { parseMarkdownQuotesToSegments, type DraftSegment } from "../chat/composer-model";
import { CodeRefChip } from "./CodeRefChip";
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
          return (
            <span
              key={idx}
              className="mention-chip"
              data-kind={seg.kind}
              title={seg.path ?? seg.label}
            >
              {seg.kind === "image" || seg.kind === "video" ? seg.label : `@${seg.label}`}
            </span>
          );
        }
        if (!seg.text) return null;
        return <span key={idx}>{seg.text}</span>;
      })}
    </>
  );
}
