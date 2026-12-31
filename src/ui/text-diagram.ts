import { getDiagramSurfaceColor, type Diagram, type DiagramTheme } from "./mermaid";

const ALLOWED_TEXT_LANGS = new Set(["", "text", "plaintext", "txt", "ascii", "diagram", "box", "art"]);

const MAX_SOURCE_LENGTH = 30_000;
const MAX_LINES = 220;
const MAX_COLS = 260;
const MAX_BOXES = 120;
const MAX_SVG_SOURCE_LENGTH = 200_000;
const MAX_CACHE_ENTRIES = 64;

const CELL_W = 9.5;
const CELL_H = 22;
const CANVAS_PAD = 24;
const CORNER_R = 6;
const FONT_FAMILY = '"SF Pro Text", "PingFang SC", -apple-system, BlinkMacSystemFont, system-ui, sans-serif';

interface GridCell {
  ch: string;
  wide: boolean;
  continuation: boolean;
}

interface TextGrid {
  rows: number;
  cols: number;
  cells: GridCell[][];
}

type BorderStyle = "solid" | "rounded" | "double" | "heavy" | "dashed";

interface BoxDivider {
  row: number;
  dashed: boolean;
}

interface VerticalPartition {
  col: number;
  rowStart: number;
  rowEnd: number;
}

interface TextSection {
  rowStart: number;
  rowEnd: number;
  colStart: number;
  colEnd: number;
  lines: string[];
  centered: boolean;
  isHeader: boolean;
}

interface ParsedBox {
  id: number;
  r1: number;
  r2: number;
  c1: number;
  c2: number;
  leftByRow: number[];
  rightByRow: number[];
  style: BorderStyle;
  topTitle: string;
  dividers: BoxDivider[];
  vPartitions: VerticalPartition[];
  parentId: number | null;
  depth: number;
  hasChildren: boolean;
  colorIndex: number;
  sections: TextSection[];
}

type ArrowDir = "right" | "left" | "down" | "up";

interface ConnectorCell {
  r: number;
  c: number;
  ch: string;
  up: boolean;
  down: boolean;
  left: boolean;
  right: boolean;
  dashed: boolean;
  heavy: boolean;
  arrow: ArrowDir | null;
}

interface FreeLabel {
  row: number;
  colStart: number;
  colEnd: number;
  text: string;
  isInlineEdge: boolean;
  isTitle: boolean;
}

interface ParsedTextDiagram {
  grid: TextGrid;
  boxes: ParsedBox[];
  connectors: Map<string, ConnectorCell>;
  labels: FreeLabel[];
}

const PALETTES = {
  light: {
    bg: getDiagramSurfaceColor("light"),
    boxFill: "#ffffff",
    boxStroke: "#7a90b8",
    emphasisFill: "#f2f6ff",
    emphasisStroke: "#5b7cfa",
    dividerStroke: "#dce3ef",
    text: "#0f172a",
    mutedText: "#475569",
    line: "#64748b",
    pillFill: "#ffffff",
    pillStroke: "#cbd5e1",
    shadow: "drop-shadow(0 2px 6px rgb(15 23 42 / 0.06))",
    containers: [
      { fill: "#eff6ff", stroke: "#93c5fd" },
      { fill: "#ecfdf5", stroke: "#6ee7b7" },
      { fill: "#f5f3ff", stroke: "#c4b5fd" },
      { fill: "#fffbeb", stroke: "#fcd34d" },
      { fill: "#ecfeff", stroke: "#67e8f9" },
      { fill: "#fff1f2", stroke: "#fda4af" },
    ],
  },
  dark: {
    bg: getDiagramSurfaceColor("dark"),
    boxFill: "#21232d",
    boxStroke: "#6477a8",
    emphasisFill: "#252b42",
    emphasisStroke: "#7c93f5",
    dividerStroke: "#323748",
    text: "#edf0f7",
    mutedText: "#94a3b8",
    line: "#8b97ad",
    pillFill: "#1b1d25",
    pillStroke: "#3b4154",
    shadow: "drop-shadow(0 3px 10px rgb(0 0 0 / 0.36))",
    containers: [
      { fill: "#1b2538", stroke: "#4d6aa8" },
      { fill: "#162b24", stroke: "#3b8266" },
      { fill: "#231f38", stroke: "#6d5ca6" },
      { fill: "#2d2515", stroke: "#9c7c32" },
      { fill: "#152a30", stroke: "#3a8396" },
      { fill: "#301c22", stroke: "#9e5178" },
    ],
  },
};

const TOP_LEFT_CORNERS = new Set(["┌", "╭", "╔", "┏", "+"]);
const TOP_RIGHT_CORNERS = new Set(["┐", "╮", "╗", "┓", "+"]);
const BOT_LEFT_CORNERS = new Set(["└", "╰", "╚", "┗", "+"]);
const BOT_RIGHT_CORNERS = new Set(["┘", "╯", "╝", "┛", "+"]);

const HORIZ_BORDER_CHARS = new Set([
  "─", "═", "━", "-", "┄", "┅", "┈", "┉",
  "┬", "┴", "┼", "╦", "╩", "╬", "┳", "┻", "╋", "╤", "╧", "╪", "+",
]);

const VERT_BORDER_CHARS = new Set([
  "│", "║", "┃", "|", "┆", "┇", "┊", "┋",
  "├", "┤", "┼", "╠", "╣", "╬", "┣", "┫", "╋", "╞", "╡", "╪", "╫", "+",
]);

const LEFT_DIVIDER_JUNCTIONS = new Set(["├", "╠", "┣", "╞", "+"]);
const RIGHT_DIVIDER_JUNCTIONS = new Set(["┤", "╣", "┫", "╡", "+"]);
const TOP_VPART_JUNCTIONS = new Set(["┬", "╦", "┳", "╤", "┼", "╬", "╋", "+"]);
const BOT_VPART_JUNCTIONS = new Set(["┴", "╩", "┻", "╧", "┼", "╬", "╋", "+"]);

const UNICODE_BOX_HINT_RE = /[┌╭╔┏┐╮╗┓└╰╚┗┘╯╝┛]/;
const ASCII_BOX_HINT_RE = /\+[-=]{2,}\+/;

const textDiagramCache = new Map<string, Diagram | null>();
const svgBlockCache = new Map<string, Diagram | null>();

export function clearTextDiagramCacheForTests(): void {
  textDiagramCache.clear();
  svgBlockCache.clear();
}

export function charDisplayWidth(ch: string): number {
  const cp = ch.codePointAt(0);
  if (cp === undefined) return 0;
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  // Combining marks & zero-width joiners.
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    cp === 0x20e3
  ) {
    return 0;
  }
  // Box drawing & arrows are always single-column in monospace grids.
  if ((cp >= 0x2500 && cp <= 0x259f) || (cp >= 0x2190 && cp <= 0x21ff) || (cp >= 0x25a0 && cp <= 0x25ff)) {
    return 1;
  }
  // CJK, Hangul, Kana, fullwidth punctuation, and common emoji blocks.
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

function expandTabs(line: string): string {
  let col = 0;
  let out = "";
  for (const ch of line) {
    if (ch === "\t") {
      const spaces = 4 - (col % 4);
      out += " ".repeat(spaces);
      col += spaces;
    } else {
      out += ch;
      col += charDisplayWidth(ch);
    }
  }
  return out;
}

function buildTextGrid(rawText: string): TextGrid | null {
  if (!rawText || rawText.length > MAX_SOURCE_LENGTH) return null;
  const rawLines = rawText.replace(/\r\n?/g, "\n").split("\n").map(expandTabs);

  let firstNonBlank = 0;
  while (firstNonBlank < rawLines.length && rawLines[firstNonBlank].trim() === "") firstNonBlank++;
  let lastNonBlank = rawLines.length - 1;
  while (lastNonBlank >= firstNonBlank && rawLines[lastNonBlank].trim() === "") lastNonBlank--;
  if (firstNonBlank > lastNonBlank) return null;

  const trimmedLines = rawLines.slice(firstNonBlank, lastNonBlank + 1);
  if (trimmedLines.length < 3 || trimmedLines.length > MAX_LINES) return null;

  // Strip shared leading spaces while keeping relative column alignment intact.
  let minIndent = Infinity;
  for (const line of trimmedLines) {
    if (line.trim() === "") continue;
    const indent = /^ */.exec(line)?.[0].length ?? 0;
    if (indent < minIndent) minIndent = indent;
  }
  if (!Number.isFinite(minIndent)) minIndent = 0;

  const lines = trimmedLines.map((line) => line.slice(minIndent).replace(/\s+$/, ""));
  const rowCells: GridCell[][] = [];
  let maxCols = 0;

  for (const line of lines) {
    const cells: GridCell[] = [];
    for (const ch of line) {
      const w = charDisplayWidth(ch);
      if (w === 0) continue;
      if (w === 2) {
        cells.push({ ch, wide: true, continuation: false });
        cells.push({ ch: "", wide: false, continuation: true });
      } else {
        cells.push({ ch, wide: false, continuation: false });
      }
    }
    if (cells.length > MAX_COLS) return null;
    if (cells.length > maxCols) maxCols = cells.length;
    rowCells.push(cells);
  }

  if (maxCols < 5) return null;
  for (const row of rowCells) {
    while (row.length < maxCols) {
      row.push({ ch: " ", wide: false, continuation: false });
    }
  }
  return { rows: rowCells.length, cols: maxCols, cells: rowCells };
}

function cellChar(grid: TextGrid, r: number, c: number): string {
  if (r < 0 || r >= grid.rows || c < 0 || c >= grid.cols) return " ";
  return grid.cells[r][c].ch;
}

function sliceRowText(grid: TextGrid, r: number, cStart: number, cEnd: number): string {
  let out = "";
  const start = Math.max(0, cStart);
  const end = Math.min(grid.cols - 1, cEnd);
  for (let c = start; c <= end; c++) {
    const cell = grid.cells[r][c];
    if (!cell.continuation) out += cell.ch;
  }
  return out;
}

function borderStyleFromCorners(tl: string, horiz: string): BorderStyle {
  if (tl === "╭") return "rounded";
  if (tl === "╔" || horiz === "═") return "double";
  if (tl === "┏" || horiz === "━") return "heavy";
  if (horiz === "┄" || horiz === "┅" || horiz === "┈" || horiz === "┉") return "dashed";
  return "solid";
}

function isMatchingCornerPair(tl: string, tr: string, bl: string, br: string): boolean {
  if (tl === "+") return tr === "+" && bl === "+" && br === "+";
  if (tl === "╔") return tr === "╗" && bl === "╚" && br === "╝";
  if (tl === "┏") return tr === "┓" && bl === "┗" && br === "┛";
  if (tl === "┌" || tl === "╭") {
    return (tr === "┐" || tr === "╮") && (bl === "└" || bl === "╰") && (br === "┘" || br === "╯");
  }
  return false;
}

function isHorizBorderLine(grid: TextGrid, r: number, c1: number, c2: number): boolean {
  if (c2 - c1 < 2) return false;
  for (let c = c1 + 1; c < c2; c++) {
    if (!HORIZ_BORDER_CHARS.has(cellChar(grid, r, c))) return false;
  }
  return true;
}

function parseTopBorderTitle(grid: TextGrid, r: number, c1: number, c2: number): { valid: boolean; title: string } {
  if (c2 - c1 < 2) return { valid: false, title: "" };
  if (isHorizBorderLine(grid, r, c1, c2)) return { valid: true, title: "" };
  // Allow an embedded header label inside the top border, e.g. ┌── Frontend ──┐.
  const firstInner = cellChar(grid, r, c1 + 1);
  const lastInner = cellChar(grid, r, c2 - 1);
  if (!HORIZ_BORDER_CHARS.has(firstInner) || !HORIZ_BORDER_CHARS.has(lastInner)) {
    return { valid: false, title: "" };
  }
  let leftEnd = c1 + 1;
  while (leftEnd < c2 && HORIZ_BORDER_CHARS.has(cellChar(grid, r, leftEnd))) leftEnd++;
  let rightStart = c2 - 1;
  while (rightStart > leftEnd && HORIZ_BORDER_CHARS.has(cellChar(grid, r, rightStart))) rightStart--;
  const title = sliceRowText(grid, r, leftEnd, rightStart).trim();
  if (!title || title.length > c2 - c1 - 2) return { valid: false, title: "" };
  // Reject if embedded text contains box corners (that would bridge two separate boxes).
  if (/[┌╭╔┏┐╮╗┓└╰╚┗┘╯╝┛│║┃]/.test(title)) return { valid: false, title: "" };
  return { valid: true, title };
}

function findWallCol(
  grid: TextGrid,
  r: number,
  targetCol: number,
  minCol: number,
  maxCol: number,
  deltas: readonly number[],
): number {
  for (const delta of deltas) {
    const col = targetCol + delta;
    if (col < minCol || col > maxCol) continue;
    if (VERT_BORDER_CHARS.has(cellChar(grid, r, col))) return col;
  }
  return -1;
}

function detectBoxes(grid: TextGrid): ParsedBox[] {
  const candidates: ParsedBox[] = [];

  for (let r1 = 0; r1 < grid.rows - 2; r1++) {
    for (let c1 = 0; c1 < grid.cols - 2; c1++) {
      const tl = cellChar(grid, r1, c1);
      if (!TOP_LEFT_CORNERS.has(tl)) continue;
      const exactOnly = tl === "+";
      const leftDeltas = exactOnly ? [0] : [0, 1, -1, 2, -2];
      if (findWallCol(grid, r1 + 1, c1, 0, grid.cols - 3, leftDeltas) < 0) continue;

      // Find candidate top-right corners on row r1.
      const trCols: { c2: number; title: string }[] = [];
      for (let c2 = c1 + 2; c2 < grid.cols; c2++) {
        const ch = cellChar(grid, r1, c2);
        if (!TOP_RIGHT_CORNERS.has(ch)) continue;
        if (tl === "+" && ch !== "+") continue;
        if (tl !== "+" && ch === "+") continue;
        const parsedTop = parseTopBorderTitle(grid, r1, c1, c2);
        if (parsedTop.valid) {
          trCols.push({ c2, title: parsedTop.title });
        }
      }
      if (trCols.length === 0) continue;

      // Trace down along the left wall (allowing ±2 cols on Unicode rows for CJK drift)
      // to find candidate bottom-left corners.
      const blCandidates: { r2: number; blCol: number; leftWall: number[] }[] = [];
      const tracedLeft: number[] = [c1];
      for (let r2 = r1 + 2; r2 < grid.rows; r2++) {
        const prevRowWall = findWallCol(grid, r2 - 1, c1, 0, grid.cols - 3, leftDeltas);
        if (prevRowWall < 0) break;
        tracedLeft[r2 - 1 - r1] = prevRowWall;

        for (const d of leftDeltas) {
          const blCol = c1 + d;
          if (blCol < 0 || blCol >= grid.cols - 2) continue;
          const ch = cellChar(grid, r2, blCol);
          if (!BOT_LEFT_CORNERS.has(ch)) continue;
          if ((tl === "+" && ch !== "+") || (tl !== "+" && ch === "+")) continue;
          blCandidates.push({
            r2,
            blCol,
            leftWall: [...tracedLeft.slice(0, r2 - r1), blCol],
          });
          break;
        }
        // Keep tracing down only if a vertical wall or bottom-left corner continues near c1.
        const continues =
          findWallCol(grid, r2, c1, 0, grid.cols - 3, leftDeltas) >= 0 ||
          leftDeltas.some((d) => BOT_LEFT_CORNERS.has(cellChar(grid, r2, c1 + d)));
        if (!continues) break;
      }
      if (blCandidates.length === 0) continue;

      for (const { c2, title } of trCols) {
        const tr = cellChar(grid, r1, c2);
        for (const { r2, blCol, leftWall } of blCandidates) {
          const bl = cellChar(grid, r2, blCol);
          // Match bottom-right corner near c2 (preserving box width if left wall drifted).
          let brCol = -1;
          const shift = blCol - c1;
          const botDeltas = exactOnly
            ? [0]
            : [...new Set([shift, 0, shift + 1, shift - 1, 1, -1, shift + 2, shift - 2, 2, -2])];
          for (const d of botDeltas) {
            const col = c2 + d;
            if (col <= blCol + 1 || col >= grid.cols) continue;
            const br = cellChar(grid, r2, col);
            if (!BOT_RIGHT_CORNERS.has(br)) continue;
            if (!isMatchingCornerPair(tl, tr, bl, br)) continue;
            if (isHorizBorderLine(grid, r2, blCol, col)) {
              brCol = col;
              break;
            }
          }
          if (brCol < 0) continue;

          // Verify right vertical wall on every intermediate row (allowing CJK drift),
          // distinguishing an inner box wall from an enclosing container wall right next to it.
          const rightByRow: number[] = new Array(r2 - r1 + 1).fill(c2);
          rightByRow[0] = c2;
          rightByRow[r2 - r1] = brCol;
          let hasWallRightOfTop = false;
          for (let col = c2 + 1; col < grid.cols; col++) {
            if (VERT_BORDER_CHARS.has(cellChar(grid, r1, col)) || TOP_RIGHT_CORNERS.has(cellChar(grid, r1, col))) {
              hasWallRightOfTop = true;
              break;
            }
          }
          let wallOk = true;
          for (let r = r1 + 1; r < r2; r++) {
            const rowLeft = leftWall[r - r1];
            const rowShift = rowLeft - c1;
            const rDeltas = exactOnly
              ? [0]
              : [...new Set([0, rowShift, -1, 1, -2, 2, rowShift - 1, rowShift + 1])];
            const candidatesAtRow: number[] = [];
            for (const d of rDeltas) {
              const col = c2 + d;
              if (col <= rowLeft + 1 || col >= grid.cols) continue;
              if (VERT_BORDER_CHARS.has(cellChar(grid, r, col))) {
                candidatesAtRow.push(col);
              }
            }
            if (candidatesAtRow.length === 0) {
              wallOk = false;
              break;
            }
            if (candidatesAtRow.length === 1) {
              rightByRow[r - r1] = candidatesAtRow[0];
              continue;
            }
            const hasWallRightOnRow = (col: number): boolean => {
              for (let x = col + 1; x < grid.cols; x++) {
                if (VERT_BORDER_CHARS.has(cellChar(grid, r, x))) return true;
              }
              return false;
            };
            const matched = candidatesAtRow.find((col) => hasWallRightOnRow(col) === hasWallRightOfTop);
            rightByRow[r - r1] = matched ?? candidatesAtRow[0];
          }
          if (!wallOk) continue;

          const horizChar = cellChar(grid, r1, c1 + 1);
          const snappedC1 = Math.min(c1, blCol);
          const snappedC2 = Math.max(c2, brCol);
          candidates.push({
            id: 0,
            r1,
            r2,
            c1: snappedC1,
            c2: snappedC2,
            leftByRow: leftWall,
            rightByRow,
            style: borderStyleFromCorners(tl, horizChar),
            topTitle: title,
            dividers: [],
            vPartitions: [],
            parentId: null,
            depth: 0,
            hasChildren: false,
            colorIndex: 0,
            sections: [],
          });
          break;
        }
      }
    }
  }

  // Deduplicate exact same coordinates and resolve invalid partial overlaps.
  candidates.sort((a, b) => {
    const areaA = (a.r2 - a.r1) * (a.c2 - a.c1);
    const areaB = (b.r2 - b.r1) * (b.c2 - b.c1);
    return areaB - areaA;
  });

  const kept: ParsedBox[] = [];
  for (const cand of candidates) {
    if (kept.length >= MAX_BOXES) break;
    let conflict = false;
    for (const existing of kept) {
      if (
        cand.r1 === existing.r1 &&
        cand.r2 === existing.r2 &&
        cand.c1 === existing.c1 &&
        Math.abs(cand.c2 - existing.c2) <= 2
      ) {
        conflict = true;
        break;
      }
      const noOverlap =
        cand.r2 < existing.r1 ||
        cand.r1 > existing.r2 ||
        cand.c2 < existing.c1 ||
        cand.c1 > existing.c2;
      if (noOverlap) continue;
      // Strict containment (nested box inside container) is allowed.
      const candInsideExisting =
        cand.r1 > existing.r1 &&
        cand.r2 < existing.r2 &&
        cand.c1 > existing.c1 &&
        cand.c2 < existing.c2;
      const existingInsideCand =
        existing.r1 > cand.r1 &&
        existing.r2 < cand.r2 &&
        existing.c1 > cand.c1 &&
        existing.c2 < cand.c2;
      if (candInsideExisting || existingInsideCand) continue;
      conflict = true;
      break;
    }
    if (!conflict) {
      cand.id = kept.length;
      kept.push(cand);
    }
  }

  // Compute parent-child nesting hierarchy (smallest enclosing container wins).
  for (const box of kept) {
    let bestParent: ParsedBox | null = null;
    let bestArea = Infinity;
    for (const other of kept) {
      if (other.id === box.id) continue;
      if (
        other.r1 < box.r1 &&
        other.r2 > box.r2 &&
        other.c1 < box.c1 &&
        other.c2 > box.c2
      ) {
        const area = (other.r2 - other.r1) * (other.c2 - other.c1);
        if (area < bestArea) {
          bestArea = area;
          bestParent = other;
        }
      }
    }
    if (bestParent) {
      box.parentId = bestParent.id;
      bestParent.hasChildren = true;
    }
  }

  // Assign nesting depth & container color indices.
  const byId = new Map(kept.map((b) => [b.id, b]));
  const depthOf = (box: ParsedBox): number => {
    let d = 0;
    let cur = box.parentId !== null ? byId.get(box.parentId) ?? null : null;
    while (cur && d < 16) {
      d++;
      cur = cur.parentId !== null ? byId.get(cur.parentId) ?? null : null;
    }
    return d;
  };
  let containerSeq = 0;
  for (const box of kept) {
    box.depth = depthOf(box);
    if (box.hasChildren) {
      box.colorIndex = containerSeq++;
    }
  }

  // Detect internal horizontal dividers & vertical partitions inside leaf boxes.
  for (const box of kept) {
    if (box.hasChildren) continue;
    for (let r = box.r1 + 1; r < box.r2; r++) {
      const lc = box.leftByRow[r - box.r1];
      const leftCh = cellChar(grid, r, lc);
      const rc = box.rightByRow[r - box.r1];
      const rightCh = cellChar(grid, r, rc);
      if (
        LEFT_DIVIDER_JUNCTIONS.has(leftCh) &&
        RIGHT_DIVIDER_JUNCTIONS.has(rightCh) &&
        isHorizBorderLine(grid, r, lc, rc)
      ) {
        const sample = cellChar(grid, r, lc + 1);
        box.dividers.push({
          row: r,
          dashed: sample === "┄" || sample === "┅" || sample === "┈" || sample === "┉",
        });
      }
    }

    // Detect internal vertical partitions spanning between horizontal bands of the box.
    const bandRows = [box.r1, ...box.dividers.map((d) => d.row), box.r2];
    for (let b = 0; b < bandRows.length - 1; b++) {
      const rTop = bandRows[b];
      const rBot = bandRows[b + 1];
      if (rBot - rTop < 2) continue;
      for (let c = box.c1 + 2; c <= box.c2 - 2; c++) {
        if (!TOP_VPART_JUNCTIONS.has(cellChar(grid, rTop, c))) continue;
        if (!BOT_VPART_JUNCTIONS.has(cellChar(grid, rBot, c))) continue;
        let allVert = true;
        for (let r = rTop + 1; r < rBot; r++) {
          if (!VERT_BORDER_CHARS.has(cellChar(grid, r, c))) {
            allVert = false;
            break;
          }
        }
        if (allVert) {
          box.vPartitions.push({ col: c, rowStart: rTop, rowEnd: rBot });
        }
      }
    }
  }

  return kept;
}

function buildBoxBorderMask(grid: TextGrid, boxes: ParsedBox[]): {
  borderOwner: Int16Array[];
  leafInterior: Int16Array[];
  directOwner: Int16Array[];
} {
  const borderOwner = Array.from({ length: grid.rows }, () => new Int16Array(grid.cols).fill(-1));
  const leafInterior = Array.from({ length: grid.rows }, () => new Int16Array(grid.cols).fill(-1));
  const directOwner = Array.from({ length: grid.rows }, () => new Int16Array(grid.cols).fill(-1));

  // Paint deepest boxes last so directOwner holds the innermost box containing each cell.
  const sorted = [...boxes].sort((a, b) => a.depth - b.depth);
  for (const box of sorted) {
    for (let r = box.r1; r <= box.r2; r++) {
      const lc = box.leftByRow[r - box.r1];
      const rc = box.rightByRow[r - box.r1];
      for (let c = lc; c <= rc; c++) {
        directOwner[r][c] = box.id;
      }
    }
    for (let c = box.leftByRow[0]; c <= box.rightByRow[0]; c++) borderOwner[box.r1][c] = box.id;
    const lastIdx = box.r2 - box.r1;
    for (let c = box.leftByRow[lastIdx]; c <= box.rightByRow[lastIdx]; c++) borderOwner[box.r2][c] = box.id;
    for (let r = box.r1; r <= box.r2; r++) {
      borderOwner[r][box.leftByRow[r - box.r1]] = box.id;
      borderOwner[r][box.rightByRow[r - box.r1]] = box.id;
    }
    for (const div of box.dividers) {
      const lc = box.leftByRow[div.row - box.r1];
      const rc = box.rightByRow[div.row - box.r1];
      for (let c = lc; c <= rc; c++) borderOwner[div.row][c] = box.id;
    }
    for (const vp of box.vPartitions) {
      for (let r = vp.rowStart; r <= vp.rowEnd; r++) borderOwner[r][vp.col] = box.id;
    }
    if (!box.hasChildren) {
      for (let r = box.r1 + 1; r < box.r2; r++) {
        const lc = box.leftByRow[r - box.r1];
        const rc = box.rightByRow[r - box.r1];
        for (let c = lc + 1; c < rc; c++) {
          if (borderOwner[r][c] === -1) leafInterior[r][c] = box.id;
        }
      }
    }
  }
  return { borderOwner, leafInterior, directOwner };
}

function looksLeftAlignedList(lines: string[]): boolean {
  if (lines.length < 2) return false;
  let bulletCount = 0;
  for (const line of lines) {
    if (/^(?:[-*•·+]|(?:\d+[.)]))\s+/.test(line)) bulletCount++;
  }
  return bulletCount >= 2 || (bulletCount >= 1 && lines.length <= 3);
}

function extractBoxSections(grid: TextGrid, boxes: ParsedBox[], directOwner: Int16Array[]): void {
  for (const box of boxes) {
    if (box.hasChildren) {
      // Collect header/footer annotation lines that belong directly to this container (outside child boxes).
      const lines: { row: number; text: string }[] = [];
      for (let r = box.r1 + 1; r < box.r2; r++) {
        const rc = box.rightByRow[r - box.r1];
        let raw = "";
        let hasForeign = false;
        for (let c = box.c1 + 1; c < rc; c++) {
          if (directOwner[r][c] !== box.id) {
            hasForeign = true;
            break;
          }
          const cell = grid.cells[r][c];
          if (!cell.continuation) raw += cell.ch;
        }
        if (hasForeign) continue;
        const trimmed = raw.trim();
        // Skip rows inside containers that are purely connector lines between child boxes.
        if (!trimmed || /^[│║┃|─═━\-┄┈┌┐└┘╭╮╰╯├┤┬┴┼+▶►▸◀◄◂▲▴▼▾→←↑↓^v\s]+$/.test(trimmed)) continue;
        lines.push({ row: r, text: trimmed });
      }
      if (box.topTitle) {
        box.sections.push({
          rowStart: box.r1,
          rowEnd: box.r1 + 1,
          colStart: box.c1,
          colEnd: box.c2,
          lines: [box.topTitle],
          centered: false,
          isHeader: true,
        });
      }
      for (const item of lines) {
        box.sections.push({
          rowStart: item.row,
          rowEnd: item.row + 1,
          colStart: box.c1,
          colEnd: box.c2,
          lines: [item.text],
          centered: true,
          isHeader: item.row <= box.r1 + 2,
        });
      }
      continue;
    }

    const bandRows = [box.r1, ...box.dividers.map((d) => d.row), box.r2];
    for (let b = 0; b < bandRows.length - 1; b++) {
      const rTop = bandRows[b];
      const rBot = bandRows[b + 1];
      const bandVCols = box.vPartitions
        .filter((vp) => vp.rowStart === rTop && vp.rowEnd === rBot)
        .map((vp) => vp.col)
        .sort((a, b2) => a - b2);
      const colStops = [box.c1, ...bandVCols, box.c2];
      for (let s = 0; s < colStops.length - 1; s++) {
        const cStart = colStops[s];
        const cEnd = colStops[s + 1];
        const lines: string[] = [];
        for (let r = rTop + 1; r < rBot; r++) {
          const leftLimit = s === 0 ? box.leftByRow[r - box.r1] : cStart;
          const rightLimit = s === colStops.length - 2 ? box.rightByRow[r - box.r1] : cEnd;
          const text = sliceRowText(grid, r, leftLimit + 1, rightLimit - 1).trim();
          if (text) lines.push(text);
        }
        const isHeader = box.dividers.length > 0 && b === 0;
        const centered = isHeader || !looksLeftAlignedList(lines);
        box.sections.push({
          rowStart: rTop,
          rowEnd: rBot,
          colStart: cStart,
          colEnd: cEnd,
          lines,
          centered,
          isHeader,
        });
      }
    }
  }
}

function glyphArms(ch: string): {
  up: boolean;
  down: boolean;
  left: boolean;
  right: boolean;
  dashed: boolean;
  heavy: boolean;
  arrow: ArrowDir | null;
  ambiguous: boolean;
} | null {
  switch (ch) {
    case "─": return { up: false, down: false, left: true, right: true, dashed: false, heavy: false, arrow: null, ambiguous: false };
    case "═":
    case "━": return { up: false, down: false, left: true, right: true, dashed: false, heavy: true, arrow: null, ambiguous: false };
    case "┄":
    case "┅":
    case "┈":
    case "┉": return { up: false, down: false, left: true, right: true, dashed: true, heavy: false, arrow: null, ambiguous: false };
    case "-":
    case "=": return { up: false, down: false, left: true, right: true, dashed: false, heavy: ch === "=", arrow: null, ambiguous: true };
    case "│": return { up: true, down: true, left: false, right: false, dashed: false, heavy: false, arrow: null, ambiguous: false };
    case "║":
    case "┃": return { up: true, down: true, left: false, right: false, dashed: false, heavy: true, arrow: null, ambiguous: false };
    case "┆":
    case "┇":
    case "┊":
    case "┋": return { up: true, down: true, left: false, right: false, dashed: true, heavy: false, arrow: null, ambiguous: false };
    case "|": return { up: true, down: true, left: false, right: false, dashed: false, heavy: false, arrow: null, ambiguous: true };
    case "┌":
    case "╭": return { up: false, down: true, left: false, right: true, dashed: false, heavy: false, arrow: null, ambiguous: false };
    case "╔":
    case "┏": return { up: false, down: true, left: false, right: true, dashed: false, heavy: true, arrow: null, ambiguous: false };
    case "┐":
    case "╮": return { up: false, down: true, left: true, right: false, dashed: false, heavy: false, arrow: null, ambiguous: false };
    case "╗":
    case "┓": return { up: false, down: true, left: true, right: false, dashed: false, heavy: true, arrow: null, ambiguous: false };
    case "└":
    case "╰": return { up: true, down: false, left: false, right: true, dashed: false, heavy: false, arrow: null, ambiguous: false };
    case "╚":
    case "┗": return { up: true, down: false, left: false, right: true, dashed: false, heavy: true, arrow: null, ambiguous: false };
    case "┘":
    case "╯": return { up: true, down: false, left: true, right: false, dashed: false, heavy: false, arrow: null, ambiguous: false };
    case "╝":
    case "┛": return { up: true, down: false, left: true, right: false, dashed: false, heavy: true, arrow: null, ambiguous: false };
    case "├":
    case "╠":
    case "┣": return { up: true, down: true, left: false, right: true, dashed: false, heavy: ch !== "├", arrow: null, ambiguous: false };
    case "┤":
    case "╣":
    case "┫": return { up: true, down: true, left: true, right: false, dashed: false, heavy: ch !== "┤", arrow: null, ambiguous: false };
    case "┬":
    case "╦":
    case "┳": return { up: false, down: true, left: true, right: true, dashed: false, heavy: ch !== "┬", arrow: null, ambiguous: false };
    case "┴":
    case "╩":
    case "┻": return { up: true, down: false, left: true, right: true, dashed: false, heavy: ch !== "┴", arrow: null, ambiguous: false };
    case "┼":
    case "╬":
    case "╋": return { up: true, down: true, left: true, right: true, dashed: false, heavy: ch !== "┼", arrow: null, ambiguous: false };
    case "+": return { up: true, down: true, left: true, right: true, dashed: false, heavy: false, arrow: null, ambiguous: true };
    case "▶":
    case "►":
    case "▸":
    case "→": return { up: false, down: false, left: true, right: false, dashed: false, heavy: false, arrow: "right", ambiguous: false };
    case ">": return { up: false, down: false, left: true, right: false, dashed: false, heavy: false, arrow: "right", ambiguous: true };
    case "◀":
    case "◄":
    case "◂":
    case "←": return { up: false, down: false, left: false, right: true, dashed: false, heavy: false, arrow: "left", ambiguous: false };
    case "<": return { up: false, down: false, left: false, right: true, dashed: false, heavy: false, arrow: "left", ambiguous: true };
    case "▼":
    case "▾":
    case "↓": return { up: true, down: false, left: false, right: false, dashed: false, heavy: false, arrow: "down", ambiguous: false };
    case "v":
    case "V": return { up: true, down: false, left: false, right: false, dashed: false, heavy: false, arrow: "down", ambiguous: true };
    case "▲":
    case "▴":
    case "↑": return { up: false, down: true, left: false, right: false, dashed: false, heavy: false, arrow: "up", ambiguous: false };
    case "^": return { up: false, down: true, left: false, right: false, dashed: false, heavy: false, arrow: "up", ambiguous: true };
    default: return null;
  }
}

function cellKey(r: number, c: number): string {
  return `${r},${c}`;
}

function detectConnectors(
  grid: TextGrid,
  borderOwner: Int16Array[],
  leafInterior: Int16Array[],
): Map<string, ConnectorCell> {
  const result = new Map<string, ConnectorCell>();

  const isBorderAt = (r: number, c: number): boolean =>
    r >= 0 && r < grid.rows && c >= 0 && c < grid.cols && borderOwner[r][c] !== -1;

  const isPotentialConnectorAt = (r: number, c: number, dir: ArrowDir): boolean => {
    if (r < 0 || r >= grid.rows || c < 0 || c >= grid.cols) return false;
    if (borderOwner[r][c] !== -1) return true;
    if (leafInterior[r][c] !== -1) return false;
    const arms = glyphArms(cellChar(grid, r, c));
    if (!arms) return false;
    if (dir === "left") return arms.right || arms.arrow === "left";
    if (dir === "right") return arms.left || arms.arrow === "right";
    if (dir === "up") return arms.down || arms.arrow === "up";
    return arms.up || arms.arrow === "down";
  };

  for (let r = 0; r < grid.rows; r++) {
    for (let c = 0; c < grid.cols; c++) {
      if (borderOwner[r][c] !== -1 || leafInterior[r][c] !== -1) continue;
      const ch = cellChar(grid, r, c);
      const arms = glyphArms(ch);
      if (!arms) continue;

      if (arms.ambiguous) {
        // Filter out prose characters (-, =, |, +, >, <, v, ^) unless structurally connected.
        if (ch === "-" || ch === "=") {
          const leftConn = isPotentialConnectorAt(r, c - 1, "left");
          const rightConn = isPotentialConnectorAt(r, c + 1, "right");
          const leftChar = cellChar(grid, r, c - 1);
          const rightChar = cellChar(grid, r, c + 1);
          const isWordHyphen = /[A-Za-z0-9]/.test(leftChar) || /[A-Za-z0-9]/.test(rightChar);
          if (isWordHyphen || (!leftConn && !rightConn)) continue;
          // Require at least a 2-char horizontal connector run or direct border/arrow attachment.
          const hasNeighborLine =
            leftChar === ch || rightChar === ch ||
            isBorderAt(r, c - 1) || isBorderAt(r, c + 1) ||
            /[<>▶◀→←+]/.test(leftChar) || /[<>▶◀→←+]/.test(rightChar);
          if (!hasNeighborLine) continue;
        } else if (ch === "|") {
          const upConn = isPotentialConnectorAt(r - 1, c, "up");
          const downConn = isPotentialConnectorAt(r + 1, c, "down");
          if (!upConn && !downConn) continue;
        } else if (ch === "+") {
          const count =
            Number(isPotentialConnectorAt(r - 1, c, "up")) +
            Number(isPotentialConnectorAt(r + 1, c, "down")) +
            Number(isPotentialConnectorAt(r, c - 1, "left")) +
            Number(isPotentialConnectorAt(r, c + 1, "right"));
          if (count < 2) continue;
        } else if (ch === ">") {
          if (!isPotentialConnectorAt(r, c - 1, "left")) continue;
        } else if (ch === "<") {
          if (!isPotentialConnectorAt(r, c + 1, "right")) continue;
        } else if (ch === "v" || ch === "V") {
          const leftChar = cellChar(grid, r, c - 1);
          const rightChar = cellChar(grid, r, c + 1);
          if (/[A-Za-z0-9_.]/.test(leftChar) || /[A-Za-z0-9_.]/.test(rightChar)) continue;
          if (!isPotentialConnectorAt(r - 1, c, "up") && !isBorderAt(r + 1, c)) continue;
        } else if (ch === "^") {
          if (!isPotentialConnectorAt(r + 1, c, "down") && !isBorderAt(r - 1, c)) continue;
        }
      }

      result.set(cellKey(r, c), {
        r,
        c,
        ch,
        up: arms.up,
        down: arms.down,
        left: arms.left,
        right: arms.right,
        dashed: arms.dashed,
        heavy: arms.heavy,
        arrow: arms.arrow,
      });
    }
  }

  // Refine '+' arms to only the directions actually connected to neighbors or borders.
  for (const conn of result.values()) {
    if (conn.ch === "+") {
      conn.up = result.has(cellKey(conn.r - 1, conn.c)) || isBorderAt(conn.r - 1, conn.c);
      conn.down = result.has(cellKey(conn.r + 1, conn.c)) || isBorderAt(conn.r + 1, conn.c);
      conn.left = result.has(cellKey(conn.r, conn.c - 1)) || isBorderAt(conn.r, conn.c - 1);
      conn.right = result.has(cellKey(conn.r, conn.c + 1)) || isBorderAt(conn.r, conn.c + 1);
    }
  }
  return result;
}

function extractFreeLabels(
  grid: TextGrid,
  boxes: ParsedBox[],
  borderOwner: Int16Array[],
  leafInterior: Int16Array[],
  directOwner: Int16Array[],
  connectors: Map<string, ConnectorCell>,
): FreeLabel[] {
  const labels: FreeLabel[] = [];
  const topBoxRow = boxes.reduce((min, b) => Math.min(min, b.r1), grid.rows);

  for (let r = 0; r < grid.rows; r++) {
    let c = 0;
    while (c < grid.cols) {
      const owned =
        borderOwner[r][c] !== -1 ||
        leafInterior[r][c] !== -1 ||
        connectors.has(cellKey(r, c)) ||
        // Container header lines were already extracted into box.sections.
        (directOwner[r][c] !== -1 && isContainerHeaderRow(boxes, directOwner[r][c], r));
      const ch = cellChar(grid, r, c);
      if (owned || ch === " " || grid.cells[r][c].continuation) {
        c++;
        continue;
      }

      const start = c;
      let end = c;
      let text = "";
      let spaceRun = 0;
      while (c < grid.cols) {
        const isFree =
          borderOwner[r][c] === -1 &&
          leafInterior[r][c] === -1 &&
          !connectors.has(cellKey(r, c)) &&
          !(directOwner[r][c] !== -1 && isContainerHeaderRow(boxes, directOwner[r][c], r));
        if (!isFree) break;
        const cell = grid.cells[r][c];
        if (cell.continuation) {
          end = c;
          c++;
          continue;
        }
        if (cell.ch === " ") {
          spaceRun++;
          if (spaceRun >= 2) break;
          text += " ";
          c++;
        } else {
          spaceRun = 0;
          text += cell.ch;
          end = c;
          c++;
        }
      }

      const trimmed = text.trim();
      if (!trimmed) continue;

      const hasLeftHoriz =
        connectors.get(cellKey(r, start - 1))?.right ||
        connectors.get(cellKey(r, start - 2))?.right;
      const hasRightHoriz =
        connectors.get(cellKey(r, end + 1))?.left ||
        connectors.get(cellKey(r, end + 2))?.left;

      labels.push({
        row: r,
        colStart: start,
        colEnd: end,
        text: trimmed,
        isInlineEdge: Boolean(hasLeftHoriz && hasRightHoriz),
        isTitle: r < topBoxRow && boxes.length > 0,
      });
    }
  }
  return labels;
}

function isContainerHeaderRow(boxes: ParsedBox[], boxId: number, row: number): boolean {
  const box = boxes[boxId];
  if (!box || !box.hasChildren) return false;
  return box.sections.some((sec) => sec.rowStart === row);
}

function isPureTableDiagram(boxes: ParsedBox[], connectors: Map<string, ConnectorCell>): boolean {
  if (connectors.size > 0) return false;
  if (boxes.length === 0) return true;
  if (boxes.length === 1) {
    const only = boxes[0];
    // Single box with no connectors and no nested child boxes is either a CLI table or a decorative frame.
    if (!only.hasChildren) return true;
  }
  return false;
}

function parseTextDiagram(rawText: string): ParsedTextDiagram | null {
  if (!UNICODE_BOX_HINT_RE.test(rawText) && !ASCII_BOX_HINT_RE.test(rawText)) return null;
  const grid = buildTextGrid(rawText);
  if (!grid) return null;

  const boxes = detectBoxes(grid);
  if (boxes.length === 0) return null;

  const { borderOwner, leafInterior, directOwner } = buildBoxBorderMask(grid, boxes);
  extractBoxSections(grid, boxes, directOwner);
  const connectors = detectConnectors(grid, borderOwner, leafInterior);

  if (isPureTableDiagram(boxes, connectors)) return null;

  const labels = extractFreeLabels(grid, boxes, borderOwner, leafInterior, directOwner, connectors);
  return { grid, boxes, connectors, labels };
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function estimateTextPx(text: string, fontSize: number): number {
  let width = 0;
  for (const ch of text) {
    const w = charDisplayWidth(ch);
    if (w === 2) width += fontSize * 1.02;
    else if (ch === " ") width += fontSize * 0.32;
    else width += fontSize * 0.58;
  }
  return width;
}

function colToX(col: number): number {
  return CANVAS_PAD + (col + 0.5) * CELL_W;
}

function rowToY(row: number): number {
  return CANVAS_PAD + (row + 0.5) * CELL_H;
}

function boxRect(box: ParsedBox): { x: number; y: number; w: number; h: number } {
  const x = colToX(box.c1);
  const y = rowToY(box.r1);
  const w = (box.c2 - box.c1) * CELL_W;
  const h = (box.r2 - box.r1) * CELL_H;
  return { x, y, w, h };
}

function renderConnectorsSvg(parsed: ParsedTextDiagram, strokeColor: string): string {
  const { grid, boxes, connectors } = parsed;
  if (connectors.size === 0) return "";

  const { borderOwner } = buildBoxBorderMask(grid, boxes);
  const boxRects = new Map(boxes.map((b) => [b.id, boxRect(b)]));

  const isLCorner = (cell: ConnectorCell): boolean => {
    if (cell.arrow) return false;
    const h = Number(cell.left) + Number(cell.right);
    const v = Number(cell.up) + Number(cell.down);
    return h === 1 && v === 1;
  };

  const parts: string[] = [];

  // 1. Render smooth rounded L-corners.
  for (const cell of connectors.values()) {
    if (!isLCorner(cell)) continue;
    const cx = colToX(cell.c);
    const cy = rowToY(cell.r);
    const rx = Math.min(CORNER_R, CELL_W * 0.45);
    const ry = Math.min(CORNER_R, CELL_H * 0.4);
    const hx = cell.left ? cx - rx : cx + rx;
    const vy = cell.up ? cy - ry : cy + ry;
    const sw = cell.heavy ? 2 : 1.5;
    const dash = cell.dashed ? ' stroke-dasharray="5 4"' : "";
    parts.push(`<path d="M${hx.toFixed(1)},${cy.toFixed(1)} Q${cx.toFixed(1)},${cy.toFixed(1)} ${cx.toFixed(1)},${vy.toFixed(1)}" stroke-width="${sw}"${dash}/>`);
  }

  // 2. Render contiguous horizontal runs.
  for (let r = 0; r < grid.rows; r++) {
    let c = 0;
    while (c < grid.cols) {
      const cell = connectors.get(cellKey(r, c));
      if (!cell || (!cell.left && !cell.right)) {
        c++;
        continue;
      }
      if (cell.arrow === "right" || cell.arrow === "left") {
        c++;
        continue;
      }
      const start = c;
      let end = c;
      let dashed = cell.dashed;
      let heavy = cell.heavy;
      while (end + 1 < grid.cols) {
        const next = connectors.get(cellKey(r, end + 1));
        if (!next || (!next.left && !next.right) || next.arrow) break;
        if (!connectors.get(cellKey(r, end))?.right && !next.left) break;
        dashed = dashed || next.dashed;
        heavy = heavy || next.heavy;
        end++;
      }

      const startCell = connectors.get(cellKey(r, start))!;
      const endCell = connectors.get(cellKey(r, end))!;
      const rx = Math.min(CORNER_R, CELL_W * 0.45);

      let x1 = isLCorner(startCell) ? colToX(start) + rx : colToX(start) - CELL_W * 0.5;
      let x2 = isLCorner(endCell) ? colToX(end) - rx : colToX(end) + CELL_W * 0.5;

      // Snap left start to adjacent box border or left-pointing arrow base.
      const leftArrow = connectors.get(cellKey(r, start - 1));
      if (!isLCorner(startCell)) {
        if (leftArrow?.arrow === "left") {
          x1 = colToX(start - 1) + 3;
        } else if (start > 0 && borderOwner[r][start - 1] !== -1) {
          const b = boxRects.get(borderOwner[r][start - 1]);
          x1 = b ? b.x + b.w : colToX(start - 1);
        } else if (
          start > 1 &&
          cellChar(grid, r, start - 1) === " " &&
          borderOwner[r][start - 2] !== -1
        ) {
          const b = boxRects.get(borderOwner[r][start - 2]);
          x1 = b ? b.x + b.w : colToX(start - 2);
        } else if (!startCell.left) {
          x1 = colToX(start);
        }
      }

      // Snap right end to adjacent box border or right-pointing arrow base.
      const rightArrow = connectors.get(cellKey(r, end + 1));
      if (!isLCorner(endCell)) {
        if (rightArrow?.arrow === "right") {
          x2 = colToX(end + 1) - 3;
        } else if (end + 1 < grid.cols && borderOwner[r][end + 1] !== -1) {
          const b = boxRects.get(borderOwner[r][end + 1]);
          x2 = b ? b.x : colToX(end + 1);
        } else if (
          end + 2 < grid.cols &&
          cellChar(grid, r, end + 1) === " " &&
          borderOwner[r][end + 2] !== -1
        ) {
          const b = boxRects.get(borderOwner[r][end + 2]);
          x2 = b ? b.x : colToX(end + 2);
        } else if (!endCell.right) {
          x2 = colToX(end);
        }
      }

      const y = rowToY(r);
      if (x2 > x1 + 0.5) {
        const sw = heavy ? 2 : 1.5;
        const dash = dashed ? ' stroke-dasharray="5 4"' : "";
        parts.push(`<path d="M${x1.toFixed(1)},${y.toFixed(1)} L${x2.toFixed(1)},${y.toFixed(1)}" stroke-width="${sw}"${dash}/>`);
      }
      c = end + 1;
    }
  }

  // 3. Render contiguous vertical runs.
  for (let c = 0; c < grid.cols; c++) {
    let r = 0;
    while (r < grid.rows) {
      const cell = connectors.get(cellKey(r, c));
      if (!cell || (!cell.up && !cell.down) || cell.arrow) {
        r++;
        continue;
      }
      const start = r;
      let end = r;
      let dashed = cell.dashed;
      let heavy = cell.heavy;
      while (end + 1 < grid.rows) {
        const next = connectors.get(cellKey(end + 1, c));
        if (!next || (!next.up && !next.down) || next.arrow) break;
        dashed = dashed || next.dashed;
        heavy = heavy || next.heavy;
        end++;
      }

      const startCell = connectors.get(cellKey(start, c))!;
      const endCell = connectors.get(cellKey(end, c))!;
      const ry = Math.min(CORNER_R, CELL_H * 0.4);

      let y1 = isLCorner(startCell) ? rowToY(start) + ry : rowToY(start) - CELL_H * 0.5;
      let y2 = isLCorner(endCell) ? rowToY(end) - ry : rowToY(end) + CELL_H * 0.5;

      // Snap top end to adjacent box border or upward arrow base.
      const upArrow = connectors.get(cellKey(start - 1, c));
      if (!isLCorner(startCell)) {
        if (upArrow?.arrow === "up") {
          y1 = rowToY(start - 1) + 4;
        } else if (start > 0 && borderOwner[start - 1][c] !== -1) {
          y1 = rowToY(start - 1);
        } else if (!startCell.up) {
          y1 = rowToY(start);
        }
      }

      // Snap bottom end to adjacent box border or downward arrow base.
      const downArrow = connectors.get(cellKey(end + 1, c));
      if (!isLCorner(endCell)) {
        if (downArrow?.arrow === "down") {
          y2 = rowToY(end + 1) - 4;
        } else if (end + 1 < grid.rows && borderOwner[end + 1][c] !== -1) {
          y2 = rowToY(end + 1);
        } else if (!endCell.down) {
          y2 = rowToY(end);
        }
      }

      const x = colToX(c);
      if (y2 > y1 + 0.5) {
        const sw = heavy ? 2 : 1.5;
        const dash = dashed ? ' stroke-dasharray="5 4"' : "";
        parts.push(`<path d="M${x.toFixed(1)},${y1.toFixed(1)} L${x.toFixed(1)},${y2.toFixed(1)}" stroke-width="${sw}"${dash}/>`);
      }
      r = end + 1;
    }
  }

  // 4. Render crisp modern arrowheads (plus short stems for standalone 1-cell arrows between boxes).
  const ARROW_LEN = 9;
  const ARROW_HALF_W = 5;

  for (const cell of connectors.values()) {
    if (!cell.arrow) continue;
    const cx = colToX(cell.c);
    const cy = rowToY(cell.r);

    if (cell.arrow === "down") {
      const boxBelow = cell.r + 1 < grid.rows ? borderOwner[cell.r + 1][cell.c] : -1;
      const tipY = boxBelow !== -1 ? (boxRects.get(boxBelow)?.y ?? cy + CELL_H * 0.5) - 1 : cy + CELL_H * 0.35;
      const baseY = tipY - ARROW_LEN;
      const boxAbove = cell.r > 0 ? borderOwner[cell.r - 1][cell.c] : -1;
      const hasUpLine = connectors.has(cellKey(cell.r - 1, cell.c));
      if (boxAbove !== -1) {
        const stemStart = rowToY(cell.r - 1);
        if (baseY > stemStart) {
          parts.push(`<path d="M${cx.toFixed(1)},${stemStart.toFixed(1)} L${cx.toFixed(1)},${(baseY + 1).toFixed(1)}" stroke-width="1.5"/>`);
        }
      } else if (hasUpLine) {
        const prevEnd = rowToY(cell.r) - 4;
        if (baseY > prevEnd - 1) {
          parts.push(`<path d="M${cx.toFixed(1)},${(prevEnd - 1).toFixed(1)} L${cx.toFixed(1)},${(baseY + 1).toFixed(1)}" stroke-width="1.5"/>`);
        }
      }
      parts.push(
        `<path class="marker" d="M${cx.toFixed(1)},${tipY.toFixed(1)} L${(cx - ARROW_HALF_W).toFixed(1)},${baseY.toFixed(1)} L${(cx + ARROW_HALF_W).toFixed(1)},${baseY.toFixed(1)} Z" fill="${strokeColor}" stroke="none"/>`,
      );
    } else if (cell.arrow === "up") {
      const boxAbove = cell.r > 0 ? borderOwner[cell.r - 1][cell.c] : -1;
      const boxAboveRect = boxAbove !== -1 ? boxRects.get(boxAbove) : undefined;
      const tipY = boxAboveRect ? boxAboveRect.y + boxAboveRect.h + 1 : cy - CELL_H * 0.35;
      const baseY = tipY + ARROW_LEN;
      const boxBelow = cell.r + 1 < grid.rows ? borderOwner[cell.r + 1][cell.c] : -1;
      const hasDownLine = connectors.has(cellKey(cell.r + 1, cell.c));
      if (boxBelow !== -1) {
        const stemEnd = rowToY(cell.r + 1);
        if (stemEnd > baseY) {
          parts.push(`<path d="M${cx.toFixed(1)},${(baseY - 1).toFixed(1)} L${cx.toFixed(1)},${stemEnd.toFixed(1)}" stroke-width="1.5"/>`);
        }
      } else if (hasDownLine) {
        const nextStart = rowToY(cell.r) + 4;
        if (nextStart > baseY - 1) {
          parts.push(`<path d="M${cx.toFixed(1)},${(baseY - 1).toFixed(1)} L${cx.toFixed(1)},${(nextStart + 1).toFixed(1)}" stroke-width="1.5"/>`);
        }
      }
      parts.push(
        `<path class="marker" d="M${cx.toFixed(1)},${tipY.toFixed(1)} L${(cx - ARROW_HALF_W).toFixed(1)},${baseY.toFixed(1)} L${(cx + ARROW_HALF_W).toFixed(1)},${baseY.toFixed(1)} Z" fill="${strokeColor}" stroke="none"/>`,
      );
    } else if (cell.arrow === "right") {
      const directRight = cell.c + 1 < grid.cols ? borderOwner[cell.r][cell.c + 1] : -1;
      const spacedRight =
        directRight === -1 && cell.c + 2 < grid.cols && cellChar(grid, cell.r, cell.c + 1) === " "
          ? borderOwner[cell.r][cell.c + 2]
          : -1;
      const targetBoxId = directRight !== -1 ? directRight : spacedRight;
      const targetRect = targetBoxId !== -1 ? boxRects.get(targetBoxId) : undefined;
      const tipX = targetRect ? targetRect.x - 1.5 : cx + CELL_W * 0.45;
      const baseX = tipX - ARROW_LEN;
      const directLeft = cell.c > 0 ? borderOwner[cell.r][cell.c - 1] : -1;
      const spacedLeft =
        directLeft === -1 && cell.c > 1 && cellChar(grid, cell.r, cell.c - 1) === " "
          ? borderOwner[cell.r][cell.c - 2]
          : -1;
      const sourceBoxId = directLeft !== -1 ? directLeft : spacedLeft;
      const sourceRect = sourceBoxId !== -1 ? boxRects.get(sourceBoxId) : undefined;
      const hasLeftLine = connectors.has(cellKey(cell.r, cell.c - 1));
      if (sourceRect) {
        const stemStart = sourceRect.x + sourceRect.w;
        if (baseX > stemStart) {
          parts.push(`<path d="M${stemStart.toFixed(1)},${cy.toFixed(1)} L${(baseX + 1).toFixed(1)},${cy.toFixed(1)}" stroke-width="1.5"/>`);
        }
      } else if (hasLeftLine) {
        const prevEnd = Math.min(colToX(cell.c) - 3, baseX);
        if (baseX > prevEnd - 1) {
          parts.push(`<path d="M${(prevEnd - 1).toFixed(1)},${cy.toFixed(1)} L${(baseX + 1).toFixed(1)},${cy.toFixed(1)}" stroke-width="1.5"/>`);
        }
      }
      parts.push(
        `<path class="marker" d="M${tipX.toFixed(1)},${cy.toFixed(1)} L${baseX.toFixed(1)},${(cy - ARROW_HALF_W).toFixed(1)} L${baseX.toFixed(1)},${(cy + ARROW_HALF_W).toFixed(1)} Z" fill="${strokeColor}" stroke="none"/>`,
      );
    } else if (cell.arrow === "left") {
      const directLeft = cell.c > 0 ? borderOwner[cell.r][cell.c - 1] : -1;
      const spacedLeft =
        directLeft === -1 && cell.c > 1 && cellChar(grid, cell.r, cell.c - 1) === " "
          ? borderOwner[cell.r][cell.c - 2]
          : -1;
      const targetBoxId = directLeft !== -1 ? directLeft : spacedLeft;
      const targetRect = targetBoxId !== -1 ? boxRects.get(targetBoxId) : undefined;
      const tipX = targetRect ? targetRect.x + targetRect.w + 1.5 : cx - CELL_W * 0.45;
      const baseX = tipX + ARROW_LEN;
      const directRight = cell.c + 1 < grid.cols ? borderOwner[cell.r][cell.c + 1] : -1;
      const spacedRight =
        directRight === -1 && cell.c + 2 < grid.cols && cellChar(grid, cell.r, cell.c + 1) === " "
          ? borderOwner[cell.r][cell.c + 2]
          : -1;
      const sourceBoxId = directRight !== -1 ? directRight : spacedRight;
      const sourceRect = sourceBoxId !== -1 ? boxRects.get(sourceBoxId) : undefined;
      const hasRightLine = connectors.has(cellKey(cell.r, cell.c + 1));
      if (sourceRect) {
        const stemEnd = sourceRect.x;
        if (stemEnd > baseX) {
          parts.push(`<path d="M${(baseX - 1).toFixed(1)},${cy.toFixed(1)} L${stemEnd.toFixed(1)},${cy.toFixed(1)}" stroke-width="1.5"/>`);
        }
      } else if (hasRightLine) {
        const nextStart = Math.max(colToX(cell.c) + 3, baseX);
        if (nextStart > baseX - 1) {
          parts.push(`<path d="M${(baseX - 1).toFixed(1)},${cy.toFixed(1)} L${(nextStart + 1).toFixed(1)},${cy.toFixed(1)}" stroke-width="1.5"/>`);
        }
      }
      parts.push(
        `<path class="marker" d="M${tipX.toFixed(1)},${cy.toFixed(1)} L${baseX.toFixed(1)},${(cy - ARROW_HALF_W).toFixed(1)} L${baseX.toFixed(1)},${(cy + ARROW_HALF_W).toFixed(1)} Z" fill="${strokeColor}" stroke="none"/>`,
      );
    }
  }

  // 5. Bridge pass-through crossings (┼/╬/╋) on container borders to adjacent inner box walls.
  for (const box of boxes) {
    if (!box.hasChildren) continue;
    for (let c = box.c1 + 1; c < box.c2; c++) {
      const topCh = cellChar(grid, box.r1, c);
      if (topCh === "┼" || topCh === "╬" || topCh === "╋") {
        if (box.r1 + 1 < grid.rows && borderOwner[box.r1 + 1][c] !== -1) {
          const x = colToX(c);
          parts.push(`<path d="M${x.toFixed(1)},${rowToY(box.r1).toFixed(1)} L${x.toFixed(1)},${rowToY(box.r1 + 1).toFixed(1)}" stroke-width="1.5"/>`);
        }
      }
      const botCh = cellChar(grid, box.r2, c);
      if (botCh === "┼" || botCh === "╬" || botCh === "╋") {
        if (box.r2 > 0 && borderOwner[box.r2 - 1][c] !== -1) {
          const x = colToX(c);
          parts.push(`<path d="M${x.toFixed(1)},${rowToY(box.r2 - 1).toFixed(1)} L${x.toFixed(1)},${rowToY(box.r2).toFixed(1)}" stroke-width="1.5"/>`);
        }
      }
    }
    for (let r = box.r1 + 1; r < box.r2; r++) {
      const leftCh = cellChar(grid, r, box.c1);
      if (leftCh === "┼" || leftCh === "╬" || leftCh === "╋") {
        if (box.c1 + 1 < grid.cols && borderOwner[r][box.c1 + 1] !== -1) {
          const y = rowToY(r);
          parts.push(`<path d="M${colToX(box.c1).toFixed(1)},${y.toFixed(1)} L${colToX(box.c1 + 1).toFixed(1)},${y.toFixed(1)}" stroke-width="1.5"/>`);
        }
      }
      const rc = box.rightByRow[r - box.r1];
      const rightCh = cellChar(grid, r, rc);
      if (rightCh === "┼" || rightCh === "╬" || rightCh === "╋") {
        if (rc > 0 && borderOwner[r][rc - 1] !== -1) {
          const y = rowToY(r);
          parts.push(`<path d="M${colToX(rc - 1).toFixed(1)},${y.toFixed(1)} L${colToX(rc).toFixed(1)},${y.toFixed(1)}" stroke-width="1.5"/>`);
        }
      }
    }
  }

  return `<g class="text-diagram-edges" fill="none" stroke="${strokeColor}" stroke-linecap="round" stroke-linejoin="round">${parts.join("")}</g>`;
}

function renderSectionTextSvg(section: TextSection, textColor: string, mutedColor: string): string {
  if (section.lines.length === 0) return "";
  const x1 = colToX(section.colStart);
  const x2 = colToX(section.colEnd);
  const y1 = rowToY(section.rowStart);
  const y2 = rowToY(section.rowEnd);
  const padX = 12;
  const availW = Math.max(24, x2 - x1 - padX * 2);
  const baseFontSize = section.isHeader ? 13.5 : 13;
  const lineStep = 19;
  const totalTextH = (section.lines.length - 1) * lineStep;
  const startY = (y1 + y2) / 2 - totalTextH / 2 + 4.5;

  return section.lines
    .map((line, idx) => {
      const est = estimateTextPx(line, baseFontSize);
      const fontSize = est > availW ? Math.max(10.5, Number(((baseFontSize * availW) / est).toFixed(1))) : baseFontSize;
      const clampedAttr =
        estimateTextPx(line, fontSize) > availW + 4
          ? ` textLength="${availW.toFixed(1)}" lengthAdjust="spacingAndGlyphs"`
          : "";
      const y = startY + idx * lineStep;
      const x = section.centered ? (x1 + x2) / 2 : x1 + padX;
      const anchor = section.centered ? "middle" : "start";
      const isListHeading =
        !section.centered && idx === 0 && section.lines.length >= 2 && !/^(?:[-*•·+]|(?:\d+[.)]))\s+/.test(line);
      const weight = section.isHeader || isListHeading ? ' font-weight="600"' : ' font-weight="500"';
      const fill = !section.isHeader && idx > 0 && section.lines.length >= 2 && /^\(.*\)$/.test(line)
        ? mutedColor
        : textColor;
      return `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" text-anchor="${anchor}" fill="${fill}" font-size="${fontSize}"${weight}${clampedAttr}>${escapeXml(line)}</text>`;
    })
    .join("");
}

function renderTextDiagramSvg(parsed: ParsedTextDiagram, theme: DiagramTheme): { svg: string; width: number; height: number } {
  const p = PALETTES[theme];
  const width = Math.ceil(parsed.grid.cols * CELL_W + CANVAS_PAD * 2);
  const height = Math.ceil(parsed.grid.rows * CELL_H + CANVAS_PAD * 2);

  // Paint containers first (outermost -> innermost), then edges, then leaf boxes & labels.
  const containers = parsed.boxes.filter((b) => b.hasChildren).sort((a, b) => a.depth - b.depth);
  const leaves = parsed.boxes.filter((b) => !b.hasChildren);

  const containerSvg = containers
    .map((box) => {
      const r = boxRect(box);
      const swatch = p.containers[box.colorIndex % p.containers.length];
      const dash = box.style === "dashed" ? ' stroke-dasharray="6 4"' : "";
      const titleSvg = box.sections
        .map((sec) => {
          if (sec.lines.length === 0) return "";
          const label = sec.lines[0];
          if (sec.rowStart === box.r1) {
            const pillW = Math.max(40, estimateTextPx(label, 12.5) + 18);
            const pillH = 22;
            const px = r.x + 14;
            const py = r.y - pillH / 2;
            return (
              `<rect x="${px.toFixed(1)}" y="${py.toFixed(1)}" width="${pillW.toFixed(1)}" height="${pillH}" rx="6" ry="6" fill="${swatch.fill}" stroke="${swatch.stroke}" stroke-width="1"/>` +
              `<text x="${(px + pillW / 2).toFixed(1)}" y="${(r.y + 4).toFixed(1)}" text-anchor="middle" fill="${p.text}" font-size="12.5" font-weight="600">${escapeXml(label)}</text>`
            );
          }
          const x = sec.centered ? r.x + r.w / 2 : r.x + 14;
          const y = rowToY(sec.rowStart) + 4.5;
          const anchor = sec.centered ? "middle" : "start";
          return `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" text-anchor="${anchor}" fill="${p.text}" font-size="13" font-weight="600">${escapeXml(label)}</text>`;
        })
        .join("");
      return (
        `<g class="text-diagram-container">` +
        `<rect x="${r.x.toFixed(1)}" y="${r.y.toFixed(1)}" width="${r.w.toFixed(1)}" height="${r.h.toFixed(1)}" rx="12" ry="12" fill="${swatch.fill}" stroke="${swatch.stroke}" stroke-width="1.25"${dash} filter="${p.shadow}"/>` +
        titleSvg +
        `</g>`
      );
    })
    .join("");

  const leafSvg = leaves
    .map((box) => {
      const r = boxRect(box);
      const emphasized = box.style === "double" || box.style === "heavy";
      const fill = emphasized ? p.emphasisFill : p.boxFill;
      const stroke = emphasized ? p.emphasisStroke : p.boxStroke;
      const strokeWidth = emphasized ? 1.75 : 1.5;
      const rx = box.style === "rounded" ? 13 : 8;
      const dash = box.style === "dashed" ? ' stroke-dasharray="6 4"' : "";

      const dividersSvg = box.dividers
        .map((div) => {
          const y = rowToY(div.row);
          const divDash = div.dashed ? ' stroke-dasharray="4 3"' : "";
          return `<line x1="${r.x.toFixed(1)}" y1="${y.toFixed(1)}" x2="${(r.x + r.w).toFixed(1)}" y2="${y.toFixed(1)}" stroke="${p.dividerStroke}" stroke-width="1"${divDash}/>`;
        })
        .join("");

      const vPartsSvg = box.vPartitions
        .map((vp) => {
          const x = colToX(vp.col);
          const y1 = rowToY(vp.rowStart);
          const y2 = rowToY(vp.rowEnd);
          return `<line x1="${x.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${p.dividerStroke}" stroke-width="1"/>`;
        })
        .join("");

      const textSvg = box.sections.map((sec) => renderSectionTextSvg(sec, p.text, p.mutedText)).join("");

      return (
        `<g class="text-diagram-box">` +
        `<rect x="${r.x.toFixed(1)}" y="${r.y.toFixed(1)}" width="${r.w.toFixed(1)}" height="${r.h.toFixed(1)}" rx="${rx}" ry="${rx}" fill="${fill}" stroke="${stroke}" stroke-width="${strokeWidth}"${dash} filter="${p.shadow}"/>` +
        dividersSvg +
        vPartsSvg +
        textSvg +
        `</g>`
      );
    })
    .join("");

  const edgesSvg = renderConnectorsSvg(parsed, p.line);

  const labelsSvg = parsed.labels
    .map((label) => {
      const y = rowToY(label.row);
      if (label.isInlineEdge) {
        const cx = (colToX(label.colStart) + colToX(label.colEnd)) / 2;
        const estW = Math.max(28, estimateTextPx(label.text, 12) + 14);
        const pillH = 22;
        return (
          `<g class="text-diagram-edge-label">` +
          `<rect x="${(cx - estW / 2).toFixed(1)}" y="${(y - pillH / 2).toFixed(1)}" width="${estW.toFixed(1)}" height="${pillH}" rx="6" ry="6" fill="${p.pillFill}" stroke="${p.pillStroke}" stroke-width="1"/>` +
          `<text x="${cx.toFixed(1)}" y="${(y + 4).toFixed(1)}" text-anchor="middle" fill="${p.text}" font-size="12" font-weight="500">${escapeXml(label.text)}</text>` +
          `</g>`
        );
      }
      const x = colToX(label.colStart) - CELL_W * 0.4;
      const fontSize = label.isTitle ? 14 : 12.5;
      const weight = label.isTitle ? ' font-weight="600"' : ' font-weight="500"';
      const fill = label.isTitle ? p.text : p.mutedText;
      return `<text x="${x.toFixed(1)}" y="${(y + 4.5).toFixed(1)}" text-anchor="start" fill="${fill}" font-size="${fontSize}"${weight}>${escapeXml(label.text)}</text>`;
    })
    .join("");

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" font-family='${FONT_FAMILY}'>` +
    `<rect x="0" y="0" width="${width}" height="${height}" fill="${p.bg}"/>` +
    containerSvg +
    edgesSvg +
    leafSvg +
    `<g class="text-diagram-labels">${labelsSvg}</g>` +
    `</svg>`;

  return { svg, width, height };
}

function encodeSvgBase64(svg: string): string {
  const bytes = new TextEncoder().encode(svg);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

function extractFenceLanguage(className = ""): string {
  return /(?:^|\s)language-([^\s]+)/i.exec(className)?.[1].toLowerCase() ?? "";
}

export function isTextBoxDiagram(text: string, className = ""): boolean {
  const lang = extractFenceLanguage(className);
  if (!ALLOWED_TEXT_LANGS.has(lang)) return false;
  return parseTextDiagram(text) !== null;
}

export function renderTextBoxDiagram(text: string, theme: DiagramTheme = "light"): Diagram | null {
  const cacheKey = `${theme}\0${text}`;
  if (textDiagramCache.has(cacheKey)) {
    const cached = textDiagramCache.get(cacheKey) ?? null;
    textDiagramCache.delete(cacheKey);
    textDiagramCache.set(cacheKey, cached);
    return cached;
  }

  const parsed = parseTextDiagram(text);
  if (!parsed) {
    if (textDiagramCache.size >= MAX_CACHE_ENTRIES) {
      const oldest = textDiagramCache.keys().next().value;
      if (oldest !== undefined) textDiagramCache.delete(oldest);
    }
    textDiagramCache.set(cacheKey, null);
    return null;
  }

  const { svg, width, height } = renderTextDiagramSvg(parsed, theme);
  const diagram: Diagram = {
    width,
    height,
    theme,
    image: {
      kind: "image",
      id: `text-diagram-${theme}`,
      label: "Diagram",
      mediaType: "image/svg+xml",
      data: encodeSvgBase64(svg),
    },
  };
  if (textDiagramCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = textDiagramCache.keys().next().value;
    if (oldest !== undefined) textDiagramCache.delete(oldest);
  }
  textDiagramCache.set(cacheKey, diagram);
  return diagram;
}

export function isSvgDiagramBlock(text: string, className = ""): boolean {
  if (extractFenceLanguage(className) !== "svg") return false;
  return sanitizeStandaloneSvg(text) !== null;
}

function sanitizeStandaloneSvg(raw: string): { svg: string; width: number; height: number } | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_SVG_SOURCE_LENGTH) return null;
  if (!/^<svg\b[\s\S]*<\/svg>$/i.test(trimmed)) return null;

  // Strip active/embeddable elements and event handlers / external references as defense-in-depth.
  let clean = trimmed
    .replace(/<script\b[\s\S]*?<\/script>/gi, "")
    .replace(/<foreignObject\b[\s\S]*?<\/foreignObject>/gi, "")
    .replace(/<iframe\b[\s\S]*?<\/iframe>/gi, "")
    .replace(/<object\b[\s\S]*?<\/object>/gi, "")
    .replace(/<embed\b[^>]*\/?>/gi, "")
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/\s+(?:xlink:)?href\s*=\s*(?:"(?:javascript:|data:|https?:|file:|\/\/)[^"]*"|'(?:javascript:|data:|https?:|file:|\/\/)[^']*')/gi, "")
    .replace(/url\(\s*["']?(?:javascript:|https?:|file:|\/\/)[^)]*\)/gi, "none");

  const openTag = /^<svg\b[^>]*>/i.exec(clean)?.[0];
  if (!openTag) return null;

  let width = 0;
  let height = 0;
  const vbMatch = /\bviewBox\s*=\s*["']([^"']+)["']/i.exec(openTag);
  if (vbMatch) {
    const nums = vbMatch[1].trim().split(/[\s,]+/).map(Number);
    if (nums.length === 4 && nums.every(Number.isFinite) && nums[2] > 0 && nums[3] > 0) {
      width = Math.ceil(nums[2]);
      height = Math.ceil(nums[3]);
    }
  }
  if (width <= 0 || height <= 0) {
    const wMatch = /\bwidth\s*=\s*["']\s*([\d.]+)(?:px)?\s*["']/i.exec(openTag);
    const hMatch = /\bheight\s*=\s*["']\s*([\d.]+)(?:px)?\s*["']/i.exec(openTag);
    const w = wMatch ? Number(wMatch[1]) : 0;
    const h = hMatch ? Number(hMatch[1]) : 0;
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
    width = Math.ceil(w);
    height = Math.ceil(h);
  }
  if (width > 4096 || height > 4096) return null;

  clean = clean.replace(/^<svg\b[^>]*>/i, (tag) => {
    const hasXmlns = /\bxmlns\s*=/i.test(tag);
    const hasViewBox = /\bviewBox\s*=/i.test(tag);
    const stripped = tag
      .slice(0, -1)
      .replace(/\s(?:width|height)\s*=\s*(?:"[^"]*"|'[^']*')/gi, "");
    return (
      `${stripped}${hasXmlns ? "" : ' xmlns="http://www.w3.org/2000/svg"'}` +
      `${hasViewBox ? "" : ` viewBox="0 0 ${width} ${height}"`}` +
      ` width="${width}" height="${height}">`
    );
  });

  return { svg: clean, width, height };
}

export function renderSvgDiagram(text: string, theme: DiagramTheme = "light"): Diagram | null {
  const cacheKey = `${theme}\0${text}`;
  if (svgBlockCache.has(cacheKey)) {
    const cached = svgBlockCache.get(cacheKey) ?? null;
    svgBlockCache.delete(cacheKey);
    svgBlockCache.set(cacheKey, cached);
    return cached;
  }

  const sanitized = sanitizeStandaloneSvg(text);
  if (!sanitized) {
    if (svgBlockCache.size >= MAX_CACHE_ENTRIES) {
      const oldest = svgBlockCache.keys().next().value;
      if (oldest !== undefined) svgBlockCache.delete(oldest);
    }
    svgBlockCache.set(cacheKey, null);
    return null;
  }

  const diagram: Diagram = {
    width: sanitized.width,
    height: sanitized.height,
    theme,
    image: {
      kind: "image",
      id: `svg-diagram-${theme}`,
      label: "SVG",
      mediaType: "image/svg+xml",
      data: encodeSvgBase64(sanitized.svg),
    },
  };
  if (svgBlockCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = svgBlockCache.keys().next().value;
    if (oldest !== undefined) svgBlockCache.delete(oldest);
  }
  svgBlockCache.set(cacheKey, diagram);
  return diagram;
}
