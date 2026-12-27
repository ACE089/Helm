import { memo, useMemo, type MouseEvent as ReactMouseEvent } from "react";
import { msg } from "../locale";

export interface OverviewRulerProps {
  /** Total logical lines (or virtual rows) in the document */
  totalLines: number;
  /** 1-based line numbers of read symbol occurrences */
  symbolReadLines?: readonly number[];
  /** 1-based line numbers of write/declaration symbol occurrences */
  symbolWriteLines?: readonly number[];
  /** 1-based line numbers of Cmd+F search matches */
  findMatchLines?: readonly number[];
  /** 1-based line number of the active Cmd+F search match */
  activeFindLine?: number | null;
  /** 1-based line numbers for Git added lines */
  diffAddLines?: readonly number[];
  /** 1-based line numbers for Git modified lines */
  diffModifyLines?: readonly number[];
  /** 1-based line numbers for Git deleted line anchors */
  diffDeleteLines?: readonly number[];
  /** 1-based current caret line */
  cursorLine?: number | null;
  /** Called when the user clicks a point along the ruler */
  onJumpToLine?: (line: number) => void;
  reserveSpace?: boolean;
  className?: string;
}

interface RulerSegment {
  topPct: number;
  heightPct: number;
  line: number;
}

export function coalesceLineSegments(
  lines: readonly number[] | undefined,
  total: number,
  maxSegments = 160,
): RulerSegment[] {
  if (!lines || lines.length === 0 || total <= 0) return [];
  const sorted = [...new Set(lines)].filter((n) => n >= 1 && n <= total).sort((a, b) => a - b);
  if (sorted.length === 0) return [];

  const segments: RulerSegment[] = [];
  let start = sorted[0];
  let prev = sorted[0];
  for (let i = 1; i <= sorted.length; i += 1) {
    const cur = i < sorted.length ? sorted[i] : -1;
    if (cur === prev + 1) {
      prev = cur;
      continue;
    }
    const topPct = ((start - 1) / total) * 100;
    const heightPct = ((prev - start + 1) / total) * 100;
    segments.push({ topPct, heightPct, line: start });
    start = cur;
    prev = cur;
  }
  if (segments.length <= maxSegments) return segments;
  // Sample the entire document instead of dropping the bottom of dense files.
  return Array.from({ length: maxSegments }, (_, i) =>
    segments[Math.round((i * (segments.length - 1)) / Math.max(1, maxSegments - 1))],
  );
}

/**
 * Compact IDEA / VSCode Overview Ruler placed along the right edge of code & diff viewports.
 * Shows full-document symbol occurrences (read/write), Cmd+F matches, Git diff bands, and caret line.
 */
export const OverviewRuler = memo(function OverviewRuler({
  totalLines,
  symbolReadLines,
  symbolWriteLines,
  findMatchLines,
  activeFindLine,
  diffAddLines,
  diffModifyLines,
  diffDeleteLines,
  cursorLine,
  onJumpToLine,
  reserveSpace = false,
  className = "",
}: OverviewRulerProps) {
  const safeTotal = Math.max(1, totalLines);

  const addSegs = useMemo(() => coalesceLineSegments(diffAddLines, safeTotal), [diffAddLines, safeTotal]);
  const modSegs = useMemo(() => coalesceLineSegments(diffModifyLines, safeTotal), [diffModifyLines, safeTotal]);
  const delSegs = useMemo(() => coalesceLineSegments(diffDeleteLines, safeTotal), [diffDeleteLines, safeTotal]);
  const readSegs = useMemo(() => coalesceLineSegments(symbolReadLines, safeTotal), [symbolReadLines, safeTotal]);
  const writeSegs = useMemo(() => coalesceLineSegments(symbolWriteLines, safeTotal), [symbolWriteLines, safeTotal]);
  const findSegs = useMemo(() => coalesceLineSegments(findMatchLines, safeTotal), [findMatchLines, safeTotal]);

  const hasMarkers =
    addSegs.length > 0 ||
    modSegs.length > 0 ||
    delSegs.length > 0 ||
    readSegs.length > 0 ||
    writeSegs.length > 0 ||
    findSegs.length > 0 ||
    (activeFindLine != null && activeFindLine > 0) ||
    (cursorLine != null && cursorLine > 0);

  if (totalLines <= 0 || (!hasMarkers && !reserveSpace)) return null;

  const handleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!onJumpToLine) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.height <= 0) return;
    const ratio = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
    const hit = event.target as HTMLElement;
    const line = Number(hit.dataset.line);
    const targetLine = Math.min(safeTotal, Math.floor(ratio * safeTotal) + 1);
    // A one-line mark can be taller than its share of a long document.
    onJumpToLine(line > 0 && hit.offsetHeight <= 3 ? line : targetLine);
  };

  return (
    <div
      role="presentation"
      onClick={handleClick}
      title={msg("点击刻度跳转到对应行")}
      className={`code-overview-ruler relative w-[10px] shrink-0 select-none border-l border-line/50 bg-canvas/70 ${
        onJumpToLine ? "cursor-pointer" : "pointer-events-none"
      } ${className}`}
    >
      {/* Left lane (3px): Git diff stripes */}
      {addSegs.map((seg, i) => (
        <span
          key={`a-${i}`}
          data-line={seg.line}
          style={{
            top: `min(calc(100% - 3px), ${seg.topPct}%)`,
            height: `max(2px, ${seg.heightPct}%)`,
          }}
          className="absolute left-0 w-[3px] bg-[var(--diff-add-bar)] opacity-75"
        />
      ))}
      {modSegs.map((seg, i) => (
        <span
          key={`m-${i}`}
          data-line={seg.line}
          style={{
            top: `min(calc(100% - 3px), ${seg.topPct}%)`,
            height: `max(2px, ${seg.heightPct}%)`,
          }}
          className="absolute left-0 w-[3px] bg-[var(--blue)] opacity-75"
        />
      ))}
      {delSegs.map((seg, i) => (
        <span
          key={`d-${i}`}
          data-line={seg.line}
          style={{
            top: `min(calc(100% - 3px), ${seg.topPct}%)`,
            height: "2px",
          }}
          className="absolute left-0 w-[3px] bg-[var(--code-change-delete)] opacity-85"
        />
      ))}

      {/* Right lane (6px): Symbol occurrences (read = translucent sky blue, write = deeper indigo) */}
      {readSegs.map((seg, i) => (
        <span
          key={`sr-${i}`}
          data-line={seg.line}
          style={{
            top: `min(calc(100% - 3px), ${seg.topPct}%)`,
            height: `max(3px, ${seg.heightPct}%)`,
          }}
          className="absolute right-[1px] w-[6px] rounded-[1px] bg-[var(--code-ruler-symbol-read)]"
        />
      ))}
      {writeSegs.map((seg, i) => (
        <span
          key={`sw-${i}`}
          data-line={seg.line}
          style={{
            top: `min(calc(100% - 3px), ${seg.topPct}%)`,
            height: `max(3px, ${seg.heightPct}%)`,
          }}
          className="absolute right-[1px] w-[6px] rounded-[1px] bg-[var(--code-ruler-symbol-write)]"
        />
      ))}

      {/* Find match ticks (amber) */}
      {findSegs.map((seg, i) => (
        <span
          key={`f-${i}`}
          data-line={seg.line}
          style={{
            top: `min(calc(100% - 3px), ${seg.topPct}%)`,
            height: `max(3px, ${seg.heightPct}%)`,
          }}
          className="absolute right-[1px] w-[7px] rounded-[1px] bg-[var(--warn)] opacity-75"
        />
      ))}
      {activeFindLine != null && activeFindLine >= 1 && activeFindLine <= safeTotal && (
        <span
          data-line={activeFindLine}
          style={{
            top: `min(calc(100% - 3px), ${((activeFindLine - 1) / safeTotal) * 100}%)`,
            height: "3px",
          }}
          className="absolute inset-x-0 bg-[var(--warn)]"
        />
      )}

      {/* Caret position bar */}
      {cursorLine != null && cursorLine >= 1 && cursorLine <= safeTotal && (
        <span
          style={{
            top: `${((cursorLine - 1) / safeTotal) * 100}%`,
            height: "2px",
          }}
          className="pointer-events-none absolute inset-x-0 bg-[var(--ink-strong)] opacity-55"
        />
      )}
    </div>
  );
});
