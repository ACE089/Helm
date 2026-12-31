import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { useApp } from "../app-store";
import type { DiffLine } from "../chat/tool-summary";
import { applyWordHighlightsToHtml, computeBlockWordDiffs, type TextRange } from "../git/word-diff";
import { startDragSelectionAutoScroll } from "./drag-selection-scroll";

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

function computeSimpleWordDiffs(lines: readonly DiffLine[]): (TextRange[] | null)[] {
  const result: (TextRange[] | null)[] = new Array(lines.length).fill(null);
  let i = 0;

  while (i < lines.length) {
    const delIndices: number[] = [];
    while (i < lines.length && lines[i].kind === "remove") {
      delIndices.push(i);
      i += 1;
    }
    const addIndices: number[] = [];
    while (i < lines.length && lines[i].kind === "add") {
      addIndices.push(i);
      i += 1;
    }

    const matched = computeBlockWordDiffs(
      delIndices.map((idx) => lines[idx].text),
      addIndices.map((idx) => lines[idx].text),
    );
    for (let k = 0; k < delIndices.length; k += 1) {
      if (matched.del[k]) result[delIndices[k]] = matched.del[k];
    }
    for (let k = 0; k < addIndices.length; k += 1) {
      if (matched.add[k]) result[addIndices[k]] = matched.add[k];
    }

    if (delIndices.length === 0 && addIndices.length === 0) {
      i += 1;
    }
  }

  return result;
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
  const diffWordHighlight = useApp((s) => s.settings.diffWordHighlight);
  const preRef = useRef<HTMLPreElement>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => { dragCleanupRef.current?.(); }, []);

  const wordDiffs = useMemo(
    () => (tintRowBackground && diffWordHighlight ? computeSimpleWordDiffs(lines) : []),
    [lines, tintRowBackground, diffWordHighlight],
  );

  return (
    <pre
      ref={preRef}
      onMouseDown={(event) => {
        dragCleanupRef.current?.();
        dragCleanupRef.current = startDragSelectionAutoScroll(event, {
          hScroller: preRef.current,
          vScroller: preRef.current,
          selectionScope: preRef.current,
          gutterSelector: "",
          topOverlaySelector: "",
          lineSelector: "[data-simple-diff-line]",
        });
      }}
      className={`min-w-0 overflow-auto font-mono text-code leading-[var(--code-line-height)] [tab-size:4] select-text ${
        tintRowBackground ? "bg-code-block" : ""
      } ${className}`}
    >
      <div className={`w-max min-w-full ${contentClassName}`}>
        {header}
        {lines.map((line, index) => {
          const rawHtml = highlighted?.[index] ?? null;
          const isAdd = line.kind === "add";
          const signColor = isAdd ? "text-ok" : "text-danger";
          const rowBg = tintRowBackground
            ? isAdd
              ? "diff-row-add bg-ok/10"
              : "diff-row-del bg-danger/10"
            : "";
          const barClass = tintRowBackground
            ? isAdd
              ? "diff-bar-add"
              : "diff-bar-del"
            : "";
          const ranges = tintRowBackground ? wordDiffs[index] : null;
          const htmlLine =
            ranges && ranges.length > 0
              ? applyWordHighlightsToHtml(
                  rawHtml,
                  line.text,
                  ranges,
                  isAdd ? "diff-word-add" : "diff-word-del",
                )
              : rawHtml;
          const textColor = !htmlLine && tintPlainText ? signColor : "text-ink";

          return (
            <div
              key={index}
              data-simple-diff-line=""
              className={`flex min-h-[var(--code-line-height)] items-stretch whitespace-pre ${
                tintRowBackground ? "pr-2" : ""
              } ${rowBg}`}
            >
              {tintRowBackground && (
                <span
                  aria-hidden="true"
                  className={`mr-1.5 w-[2.5px] shrink-0 self-stretch ${barClass}`}
                />
              )}
              <span className={`select-none ${signColor}`}>
                {isAdd ? "+ " : "− "}
              </span>
              {htmlLine !== null ? (
                <span className={textColor} dangerouslySetInnerHTML={{ __html: htmlLine }} />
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
