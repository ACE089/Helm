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
  className?: string;
}

interface RulerSegment {
  topPct: number;
  heightPct: number;
  line: number;
}

function coalesceLineSegments(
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
    if (segments.length >= maxSegments) break;
    start = cur;
    prev = cur;
  }
  return segments;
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

  if (totalLines <= 0 || !hasMarkers) return null;

  const handleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!onJumpToLine) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.height <= 0) return;
    const ratio = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
    const targetLine = Math.max(1, Math.min(safeTotal, Math.round(ratio * (safeTotal - 1)) + 1));
    onJumpToLine(targetLine);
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
          style={{
            top: `${seg.topPct}%`,
            height: `max(2px, ${seg.heightPct}%)`,
          }}
          className="pointer-events-none absolute left-0 w-[3px] bg-[var(--diff-add-bar)] opacity-75"
        />
      ))}
      {modSegs.map((seg, i) => (
        <span
          key={`m-${i}`}
          style={{
            top: `${seg.topPct}%`,
            height: `max(2px, ${seg.heightPct}%)`,
          }}
          className="pointer-events-none absolute left-0 w-[3px] bg-[var(--blue)] opacity-75"
        />
      ))}
      {delSegs.map((seg, i) => (
        <span
          key={`d-${i}`}
          style={{
            top: `${seg.topPct}%`,
            height: "2px",
          }}
          className="pointer-events-none absolute left-0 w-[3px] bg-[var(--diff-del-bar)] opacity-85"
        />
      ))}

      {/* Right lane (6px): Symbol occurrences (read = translucent sky blue, write = deeper indigo) */}
      {readSegs.map((seg, i) => (
        <span
          key={`sr-${i}`}
          style={{
            top: `${seg.topPct}%`,
            height: `max(3px, ${seg.heightPct}%)`,
          }}
          className="pointer-events-none absolute right-[1px] w-[6px] rounded-[1px] bg-[var(--code-ruler-symbol-read)]"
        />
      ))}
      {writeSegs.map((seg, i) => (
        <span
          key={`sw-${i}`}
          style={{
            top: `${seg.topPct}%`,
            height: `max(3px, ${seg.heightPct}%)`,
          }}
          className="pointer-events-none absolute right-[1px] w-[6px] rounded-[1px] bg-[var(--code-ruler-symbol-write)]"
        />
      ))}

      {/* Find match ticks (amber) */}
      {findSegs.map((seg, i) => (
        <span
          key={`f-${i}`}
          style={{
            top: `${seg.topPct}%`,
            height: `max(3px, ${seg.heightPct}%)`,
          }}
          className="pointer-events-none absolute right-[1px] w-[7px] rounded-[1px] bg-[var(--warn)] opacity-75"
        />
      ))}
      {activeFindLine != null && activeFindLine >= 1 && activeFindLine <= safeTotal && (
        <span
          style={{
            top: `${((activeFindLine - 1) / safeTotal) * 100}%`,
            height: "3px",
          }}
          className="pointer-events-none absolute inset-x-0 rounded-[1px] bg-[var(--warn)]"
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
