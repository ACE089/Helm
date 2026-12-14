import type { ReactNode } from "react";
import type { DiffLine } from "../chat/tool-summary";

export interface SimpleDiffPreProps {
  lines: readonly DiffLine[];
  highlighted?: (string | null)[] | null;
  /** Render non-highlighted lines in their sign color (`text-ok` / `text-danger`) instead of `text-ink`. */
  tintPlainText?: boolean;
  /** Paint subtle green/red backgrounds across each line's full scrollable width. Defaults to true. */
  tintRowBackground?: boolean;
  /** Optional element rendered at the top inside the scrollable inner wrapper. */
  header?: ReactNode;
  className?: string;
  contentClassName?: string;
}

/**
 * Scrollable `<pre>` diff block that wraps lines inside a `w-max min-w-full` container so row
 * highlights and padding extend across the full horizontal scroll width on long lines.
 */
export function SimpleDiffPre({
  lines,
  highlighted,
  tintPlainText = false,
  tintRowBackground = true,
  header,
  className = "",
  contentClassName = "",
}: SimpleDiffPreProps) {
  return (
    <pre className={`min-w-0 overflow-auto font-mono text-code leading-[1.6] select-text ${className}`}>
      <div className={`w-max min-w-full ${contentClassName}`}>
        {header}
        {lines.map((line, index) => {
          const htmlLine = highlighted?.[index];
          const isAdd = line.kind === "add";
          const signColor = isAdd ? "text-ok" : "text-danger";
          const rowBg = tintRowBackground ? (isAdd ? "bg-ok/10" : "bg-danger/10") : "";
          const textColor = !htmlLine && tintPlainText ? signColor : "text-ink";
          return (
            <div
              key={index}
              className={`min-h-[1.6em] whitespace-pre ${tintRowBackground ? "px-1" : ""} ${rowBg}`}
            >
              <span className={`select-none ${signColor}`}>
                {isAdd ? "+ " : "− "}
              </span>
              {htmlLine ? (
                <span className="text-ink" dangerouslySetInnerHTML={{ __html: htmlLine }} />
              ) : (
                <span className={textColor}>{line.text}</span>
              )}
            </div>
          );
        })}
      </div>
    </pre>
  );
}
