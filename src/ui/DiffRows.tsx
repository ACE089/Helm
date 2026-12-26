import { useMemo, useRef } from "react";
import type { GitDiffLine } from "../bridge/types";
import type { SplitDiffCell, SplitDiffRow } from "../git/split-diff";
import { applyWordHighlightsToHtml, type TextRange } from "../git/word-diff";
import { msg } from "../locale";
import { DiffBlameCell } from "./DiffBlame";
import { DiffCommentButton } from "./DiffComments";
import type { DiffCommentLine } from "../review/comments";

function SplitCell({
  cell,
  html,
  wordRanges,
  wrap,
  navHunkIdx,
  navRowIdx,
  navSide,
  gutterBgClass,
  textColorClass,
  onJumpToLine,
  className = "",
}: {
  cell: SplitDiffCell<"context" | "del" | "add" | "empty">;
  html?: string | null;
  wordRanges?: TextRange[] | null;
  wrap: boolean;
  navHunkIdx?: number;
  navRowIdx?: number;
  navSide?: "left" | "right";
  gutterBgClass: string;
  textColorClass: string;
  onJumpToLine?: (line: number) => void;
  className?: string;
}) {
  const commentLine: DiffCommentLine | null = cell.lineNum === null ? null
    : { side: navSide === "left" ? "old" : "new", line: cell.lineNum, text: cell.text };
  const isDel = cell.kind === "del";
  const isAdd = cell.kind === "add";
  const isEmpty = cell.kind === "empty";

  const signColor = isDel ? "text-danger" : isAdd ? "text-ok" : "text-subtle";
  const rowTint = isDel
    ? "diff-row-del"
    : isAdd
      ? "diff-row-add"
      : isEmpty
        ? "bg-surface/40"
        : "";
  const barClass = isDel ? "diff-bar-del" : isAdd ? "diff-bar-add" : "";
  const wordClass = isDel ? "diff-word-del" : "diff-word-add";

  const renderedHtml = useMemo(() => {
    if (wordRanges && wordRanges.length > 0) {
      return applyWordHighlightsToHtml(html ?? null, cell.text, wordRanges, wordClass);
    }
    return html ?? null;
  }, [html, cell.text, wordRanges, wordClass]);

  const contentClass = `flex-1 select-text pr-2.5 pl-1 ${textColorClass} ${
    wrap ? "min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]" : "whitespace-pre"
  }`;

  const navAttrs =
    cell.kind !== "empty" && navHunkIdx !== undefined
      ? {
          "data-diff-code-line": "",
          "data-diff-hunk": navHunkIdx,
          "data-diff-line": navRowIdx,
          "data-diff-side": navSide,
        }
      : {};

  return (
    <div
      data-diff-old-line={navSide === "left" ? cell.lineNum ?? undefined : undefined}
      data-diff-new-line={navSide === "right" ? cell.lineNum ?? undefined : undefined}
      className={`group/diff-line flex items-stretch ${
        wrap ? "min-w-0" : "min-h-[1.6em] min-w-full"
      } ${rowTint} ${className}`}
    >
      <div className={`shrink-0 ${wrap ? "" : `helm-diff-sticky-gutter sticky left-0 z-10 ${gutterBgClass}`}`}>
        <div className={`flex h-full items-start ${wrap ? "" : rowTint}`}>
          <DiffCommentButton line={commentLine} />
          <DiffBlameCell side={navSide === "left" ? "old" : "new"} line={cell.lineNum} />
          <span aria-hidden="true" className={`w-[2.5px] shrink-0 self-stretch ${barClass}`} />
          <button
            type="button"
            disabled={!onJumpToLine || cell.lineNum === null}
            onClick={() => {
              if (onJumpToLine && cell.lineNum !== null) onJumpToLine(cell.lineNum);
            }}
            title={
              onJumpToLine && cell.lineNum !== null
                ? msg("跳转到第 {line} 行", { line: cell.lineNum })
                : undefined
            }
            className={`inline-flex h-[calc(var(--code-size)*1.6)] min-w-[2.75rem] shrink-0 self-start select-none items-center justify-end px-1.5 text-right font-mono text-code-sm tabular-nums text-subtle disabled:opacity-100 ${
              onJumpToLine && cell.lineNum !== null
                ? "hover:text-blue focus-visible:outline-none focus-visible:text-blue"
                : ""
            }`}
          >
            {cell.lineNum ?? ""}
          </button>
          <span className={`w-4 shrink-0 self-start select-none text-center leading-[1.6] ${signColor}`}>
            {isDel ? "−" : isAdd ? "+" : " "}
          </span>
        </div>
      </div>
      {renderedHtml !== null ? (
        <span
          {...navAttrs}
          className={contentClass}
          dangerouslySetInnerHTML={{
            __html: renderedHtml.length > 0 ? renderedHtml : "\u200B",
          }}
        />
      ) : (
        <span {...navAttrs} className={contentClass}>
          {cell.text.length > 0 ? cell.text : "\u200B"}
        </span>
      )}
    </div>
  );
}

/**
 * Shared side-by-side diff rows renderer used for both real hunks and expanded unchanged lines.
 * Supports both wrapped two-column grids and horizontally synchronized panes.
 */
export function SplitDiffView({
  rows,
  highlighted,
  wordDiffs,
  wrap,
  hlClassName = "hljs",
  navHunkIdx,
  bgClass = "bg-code-block",
  gutterBgClass = "bg-code-block",
  textColorClass = "text-ink",
  isContext = false,
  onJumpToLine,
}: {
  rows: readonly SplitDiffRow[];
  highlighted: { left: (string | null)[]; right: (string | null)[] } | null;
  wordDiffs?: { left: (TextRange[] | null)[]; right: (TextRange[] | null)[] } | null;
  wrap: boolean;
  hlClassName?: string;
  navHunkIdx?: number;
  bgClass?: string;
  gutterBgClass?: string;
  textColorClass?: string;
  isContext?: boolean;
  onJumpToLine?: (line: number) => void;
}) {
  const leftRef = useRef<HTMLDivElement>(null);
  const rightRef = useRef<HTMLDivElement>(null);
  const pending = useRef<{ left: number | null; right: number | null }>({
    left: null,
    right: null,
  });

  const syncScroll = (side: "left" | "right", source: HTMLDivElement) => {
    const expected = pending.current[side];
    pending.current[side] = null;
    if (expected !== null && expected === source.scrollLeft) return;
    const otherSide = side === "left" ? "right" : "left";
    const target = otherSide === "left" ? leftRef.current : rightRef.current;
    if (!target || target.scrollLeft === source.scrollLeft) return;
    const previous = target.scrollLeft;
    target.scrollLeft = source.scrollLeft;
    if (target.scrollLeft !== previous) pending.current[otherSide] = target.scrollLeft;
  };

  const contextAttr = isContext ? { "data-diff-context-lines": "" } : {};

  if (wrap) {
    return (
      <div
        {...contextAttr}
        className={`${hlClassName} ${bgClass} font-mono text-code leading-[1.6]`}
      >
        {rows.map((row, rowIdx) => (
          <div key={rowIdx} className="grid min-h-[1.6em] grid-cols-2">
            <SplitCell
              cell={row.left}
              html={highlighted?.left[rowIdx]}
              wordRanges={wordDiffs?.left[rowIdx]}
              wrap
              navHunkIdx={navHunkIdx}
              navRowIdx={rowIdx}
              navSide="left"
              gutterBgClass={gutterBgClass}
              textColorClass={textColorClass}
              onJumpToLine={onJumpToLine}
              className="border-r border-line"
            />
            <SplitCell
              cell={row.right}
              html={highlighted?.right[rowIdx]}
              wordRanges={wordDiffs?.right[rowIdx]}
              wrap
              navHunkIdx={navHunkIdx}
              navRowIdx={rowIdx}
              navSide="right"
              gutterBgClass={gutterBgClass}
              textColorClass={textColorClass}
              onJumpToLine={onJumpToLine}
            />
          </div>
        ))}
      </div>
    );
  }

  return (
    <div
      {...contextAttr}
      className={`${hlClassName} ${bgClass} grid grid-cols-2 font-mono text-code leading-[1.6]`}
    >
      <div className="min-w-0 border-r border-line">
        <div
          ref={leftRef}
          className="overflow-x-auto"
          onScroll={(event) => syncScroll("left", event.currentTarget)}
        >
          <div className="w-max min-w-full">
            {rows.map((row, index) => (
              <SplitCell
                key={index}
                cell={row.left}
                html={highlighted?.left[index]}
                wordRanges={wordDiffs?.left[index]}
                wrap={false}
                navHunkIdx={navHunkIdx}
                navRowIdx={index}
                navSide="left"
                gutterBgClass={gutterBgClass}
                textColorClass={textColorClass}
                onJumpToLine={onJumpToLine}
              />
            ))}
          </div>
        </div>
      </div>
      <div
        ref={rightRef}
        className="min-w-0 overflow-x-auto"
        onScroll={(event) => syncScroll("right", event.currentTarget)}
      >
        <div className="w-max min-w-full">
          {rows.map((row, index) => (
            <SplitCell
              key={index}
              cell={row.right}
              html={highlighted?.right[index]}
              wordRanges={wordDiffs?.right[index]}
              wrap={false}
              navHunkIdx={navHunkIdx}
              navRowIdx={index}
              navSide="right"
              gutterBgClass={gutterBgClass}
              textColorClass={textColorClass}
              onJumpToLine={onJumpToLine}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

/**
 * Shared unified diff rows renderer used for real hunks (dual or single gutter)
 * and expanded unchanged lines.
 */
export function UnifiedDiffRows({
  lines,
  highlighted,
  wordDiffs,
  wrap,
  gutterMode = "dual",
  hlClassName = "hljs",
  navHunkIdx,
  bgClass = "bg-code-block",
  gutterBgClass = "bg-code-block",
  textColorClass = "text-ink",
  isContext = false,
  onJumpToLine,
}: {
  lines: readonly GitDiffLine[];
  highlighted: (string | null)[] | null;
  wordDiffs?: (TextRange[] | null)[] | null;
  wrap: boolean;
  gutterMode?: "dual" | "single";
  hlClassName?: string;
  navHunkIdx?: number;
  bgClass?: string;
  gutterBgClass?: string;
  textColorClass?: string;
  isContext?: boolean;
  onJumpToLine?: (line: number) => void;
}) {
  const contextAttr = isContext ? { "data-diff-context-lines": "" } : {};
  const stickyZ = gutterMode === "single" || isContext ? "z-[1]" : "z-10";

  return (
    <div
      {...contextAttr}
      className={`${hlClassName} ${
        wrap ? "" : "overflow-x-auto"
      } ${bgClass} font-mono text-code leading-[1.6]`}
    >
      <div className={wrap ? "min-w-0" : "w-max min-w-full"}>
        {lines.map((line, lineIdx) => {
          const commentSide = line.type === "del" || line.newLine === null ? "old" : "new";
          const commentNumber = commentSide === "old" ? line.oldLine : line.newLine;
          const commentLine: DiffCommentLine | null = commentNumber === null ? null
            : { side: commentSide, line: commentNumber, text: line.text };
          const isAdd = line.type === "add";
          const isDel = line.type === "del";
          const rowTint = isAdd ? "diff-row-add" : isDel ? "diff-row-del" : "";
          const barClass = isAdd ? "diff-bar-add" : isDel ? "diff-bar-del" : "";
          const sign = isAdd ? "+" : isDel ? "−" : " ";
          const signColor = isAdd ? "text-ok" : isDel ? "text-danger" : "text-subtle";
          const rawHtml = highlighted?.[lineIdx] ?? null;
          const ranges = wordDiffs?.[lineIdx];
          const htmlLine =
            ranges && ranges.length > 0
              ? applyWordHighlightsToHtml(
                  rawHtml,
                  line.text,
                  ranges,
                  isAdd ? "diff-word-add" : "diff-word-del",
                )
              : rawHtml;

          const jumpLine = line.newLine ?? line.oldLine ?? null;
          const textClass = `select-text pr-4 pl-1 ${textColorClass} ${
            wrap
              ? "min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]"
              : "whitespace-pre"
          }`;
          const navAttrs =
            navHunkIdx !== undefined
              ? {
                  "data-diff-code-line": "",
                  "data-diff-hunk": navHunkIdx,
                  "data-diff-line": lineIdx,
                  "data-diff-side": "unified",
                }
              : {};

          return (
            <div
              key={`${navHunkIdx ?? "ctx"}-${line.oldLine ?? "x"}-${line.newLine ?? "x"}-${lineIdx}`}
              data-diff-old-line={line.oldLine ?? undefined}
              data-diff-new-line={line.newLine ?? undefined}
              className={`group/diff-line flex min-h-[1.6em] min-w-full items-stretch ${rowTint}`}
            >
              <div className={`shrink-0 ${wrap ? "" : `helm-diff-sticky-gutter sticky left-0 ${stickyZ} ${gutterBgClass}`}`}>
                <div className={`flex h-full items-start ${wrap ? "" : rowTint}`}>
                  <DiffCommentButton line={commentLine} />
                  <DiffBlameCell side={isDel ? "old" : "new"} line={isDel ? line.oldLine : line.newLine} />
                  <span
                    aria-hidden="true"
                    className={`w-[2.5px] shrink-0 self-stretch ${barClass}`}
                  />
                  {gutterMode === "dual" ? (
                    <>
                      <span className="inline-flex h-[calc(var(--code-size)*1.6)] min-w-[2.75rem] shrink-0 self-start select-none items-center justify-end px-1.5 text-right font-mono text-code-sm tabular-nums text-subtle">
                        {line.oldLine ?? ""}
                      </span>
                      <button
                        type="button"
                        disabled={!onJumpToLine || jumpLine === null}
                        onClick={() => {
                          if (onJumpToLine && jumpLine !== null) onJumpToLine(jumpLine);
                        }}
                        title={
                          onJumpToLine && jumpLine !== null
                            ? msg("跳转到第 {line} 行", { line: jumpLine })
                            : undefined
                        }
                        className={`inline-flex h-[calc(var(--code-size)*1.6)] min-w-[2.75rem] shrink-0 self-start select-none items-center justify-end px-1.5 text-right font-mono text-code-sm tabular-nums text-subtle disabled:opacity-100 ${
                          onJumpToLine && jumpLine !== null
                            ? "hover:text-blue focus-visible:outline-none focus-visible:text-blue"
                            : ""
                        }`}
                      >
                        {line.newLine ?? ""}
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      disabled={!onJumpToLine || jumpLine === null}
                      onClick={() => {
                        if (onJumpToLine && jumpLine !== null) onJumpToLine(jumpLine);
                      }}
                      title={
                        onJumpToLine && jumpLine !== null
                          ? msg("跳转到第 {line} 行", { line: jumpLine })
                          : undefined
                      }
                      className={`inline-flex h-[calc(var(--code-size)*1.6)] min-w-[2.75rem] shrink-0 self-start select-none items-center justify-end px-1.5 text-right font-mono text-code-sm tabular-nums text-subtle disabled:opacity-100 ${
                        onJumpToLine && jumpLine !== null
                          ? "hover:text-blue focus-visible:outline-none focus-visible:text-blue"
                          : ""
                      }`}
                    >
                      {jumpLine ?? ""}
                    </button>
                  )}
                  <span className={`w-4 shrink-0 self-start select-none text-center leading-[1.6] ${signColor}`}>
                    {sign}
                  </span>
                </div>
              </div>
              {htmlLine !== null ? (
                <span
                  {...navAttrs}
                  className={textClass}
                  dangerouslySetInnerHTML={{
                    __html: htmlLine.length > 0 ? htmlLine : "\u200B",
                  }}
                />
              ) : (
                <span {...navAttrs} className={textClass}>
                  {line.text.length > 0 ? line.text : "\u200B"}
                </span>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
