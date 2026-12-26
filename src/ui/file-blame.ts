import type { GitBlameRange } from "../bridge/types";
import { displayVirtualFilePath, parseJarFilePath } from "./file-path-resolver";

export interface BlameLineEntry {
  range: GitBlameRange;
  committed: boolean;
  dateLabel: string;
  authorLabel: string;
  /** -1 = uncommitted, 0 = oldest committed, 1..5 = progressively newer commits */
  heatLevel: number;
}

export function formatBlameDate(epochSec: number): string {
  if (!Number.isFinite(epochSec) || epochSec <= 0) return "";
  const d = new Date(epochSec * 1000);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

export function formatBlameDateTime(epochSec: number): string {
  if (!Number.isFinite(epochSec) || epochSec <= 0) return "";
  const d = new Date(epochSec * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Expand compact Git blame ranges into a 0-based per-line array with recency heat levels. */
export function buildBlameLineMap(
  ranges: readonly GitBlameRange[],
  lineCount: number,
): (BlameLineEntry | null)[] {
  const result: (BlameLineEntry | null)[] = new Array(Math.max(0, lineCount)).fill(null);
  if (lineCount <= 0 || ranges.length === 0) return result;

  let minTime = Infinity;
  let maxTime = -Infinity;
  for (const range of ranges) {
    if (range.hash && range.authorTime > 0) {
      if (range.authorTime < minTime) minTime = range.authorTime;
      if (range.authorTime > maxTime) maxTime = range.authorTime;
    }
  }
  const span = maxTime > minTime ? maxTime - minTime : 0;

  for (const range of ranges) {
    const committed = Boolean(range.hash);
    let heatLevel = -1;
    if (committed) {
      if (!Number.isFinite(minTime) || range.authorTime <= 0) {
        heatLevel = 2;
      } else if (span === 0) {
        heatLevel = 3;
      } else {
        const ratio = Math.max(0, Math.min(1, (range.authorTime - minTime) / span));
        heatLevel = Math.min(5, Math.floor(ratio * 5.999));
      }
    }

    const entry: BlameLineEntry = {
      range,
      committed,
      dateLabel: committed ? formatBlameDate(range.authorTime) : "",
      authorLabel: committed ? range.author : "",
      heatLevel,
    };

    const startIdx = Math.max(0, range.startLine - 1);
    const endIdx = Math.min(lineCount, startIdx + Math.max(0, range.lineCount));
    for (let i = startIdx; i < endIdx; i += 1) {
      result[i] = entry;
    }
  }

  return result;
}

const HEAT_PERCENTAGES = [0, 7, 14, 21, 28, 35] as const;

export function blameCellBackground(heatLevel: number, highlighted: boolean): string | undefined {
  if (highlighted) {
    return heatLevel < 0
      ? "color-mix(in srgb, var(--muted) 16%, var(--canvas))"
      : "color-mix(in srgb, var(--blue) 42%, var(--canvas))";
  }
  if (heatLevel < 0) {
    return "color-mix(in srgb, var(--muted) 8%, var(--canvas))";
  }
  const pct = HEAT_PERCENTAGES[Math.max(0, Math.min(HEAT_PERCENTAGES.length - 1, heatLevel))];
  return pct === 0 ? undefined : `color-mix(in srgb, var(--blue) ${pct}%, var(--canvas))`;
}

/**
 * Compute concise display labels for open file tabs, adding the shortest distinguishing
 * parent folder hint when multiple tabs share the same filename.
 */
export function buildFileTabLabels(
  paths: readonly string[],
): Map<string, { label: string; secondaryLabel?: string }> {
  const result = new Map<string, { label: string; secondaryLabel?: string }>();
  const byName = new Map<
    string,
    { path: string; parts: string[]; jarName?: string }[]
  >();

  for (const path of paths) {
    const parsedJar = parseJarFilePath(path);
    const clean = displayVirtualFilePath(path).replaceAll("\\", "/");
    const parts = clean.split("/").filter(Boolean);
    const name = parts[parts.length - 1] ?? clean;
    const key = name.toLowerCase();
    const list = byName.get(key) ?? [];
    list.push({ path, parts, jarName: parsedJar?.jarName });
    byName.set(key, list);
  }

  for (const group of byName.values()) {
    if (group.length === 1) {
      const { path, parts } = group[0];
      result.set(path, { label: parts[parts.length - 1] ?? path });
      continue;
    }
    for (const item of group) {
      const label = item.parts[item.parts.length - 1] ?? item.path;
      const dirs = item.parts.slice(0, -1);
      if (dirs.length === 0) {
        result.set(
          item.path,
          item.jarName ? { label, secondaryLabel: item.jarName } : { label },
        );
        continue;
      }
      // Grow suffix segments until unique among the colliding group.
      let depth = 1;
      let stillCollides = false;
      while (depth <= dirs.length) {
        const candidate = dirs.slice(-depth).join("/");
        const collides = group.some(
          (other) =>
            other.path !== item.path &&
            other.parts.slice(0, -1).slice(-depth).join("/") === candidate,
        );
        stillCollides = collides;
        if (!collides || depth === dirs.length) break;
        depth += 1;
      }
      const secondaryLabel =
        stillCollides && item.jarName ? item.jarName : dirs.slice(-depth).join("/");
      result.set(item.path, { label, secondaryLabel });
    }
  }

  return result;
}

const MAX_ALIGN_LINES = 25_000;
const MAX_ALIGN_EDITS = 1_600;

function computeLineMatches(a: readonly string[], b: readonly string[]): (number | null)[] {
  const out = new Array<number | null>(b.length).fill(null);
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    out[prefix] = prefix;
    prefix += 1;
  }
  let aEnd = a.length;
  let bEnd = b.length;
  while (aEnd > prefix && bEnd > prefix && a[aEnd - 1] === b[bEnd - 1]) {
    aEnd -= 1;
    bEnd -= 1;
    out[bEnd] = aEnd;
  }
  const n = aEnd - prefix;
  const m = bEnd - prefix;
  if (n === 0 || m === 0 || n + m > MAX_ALIGN_LINES) return out;

  const aMid = a.slice(prefix, aEnd);
  const bMid = b.slice(prefix, bEnd);
  const max = n + m;
  const limit = Math.min(max, MAX_ALIGN_EDITS);
  const trace: Int32Array[] = [];

  let x0 = 0;
  while (x0 < n && x0 < m && aMid[x0] === bMid[x0]) x0 += 1;
  trace.push(Int32Array.of(x0));

  let solvedD = x0 === n && x0 === m ? 0 : -1;
  for (let d = 1; d <= limit && solvedD < 0; d += 1) {
    const prev = trace[d - 1];
    const curr = new Int32Array(d + 1);
    curr.fill(-1);

    for (let k = -d; k <= d; k += 2) {
      const leftX = k > -d ? prev[(k + d - 2) >> 1] : -1;
      const rightX = k < d ? prev[(k + d) >> 1] : -1;
      const candRightX = leftX >= 0 && leftX < n ? leftX + 1 : -1;
      const candDownX = rightX >= 0 && rightX - k <= m ? rightX : -1;
      if (candRightX < 0 && candDownX < 0) continue;

      let x = candDownX >= candRightX ? candDownX : candRightX;
      let y = x - k;
      while (x < n && y < m && aMid[x] === bMid[y]) {
        x += 1;
        y += 1;
      }
      curr[(k + d) >> 1] = x;
      if (x === n && y === m) {
        solvedD = d;
        break;
      }
    }
    trace.push(curr);
  }
  if (solvedD < 0) return out;

  const localMap = new Array<number | null>(m).fill(null);
  if (solvedD === 0) {
    for (let i = 0; i < x0; i += 1) localMap[i] = i;
  } else {
    let x = n;
    let y = m;
    for (let d = solvedD; d >= 1; d -= 1) {
      const prev = trace[d - 1];
      const k = x - y;
      const leftX = k > -d ? prev[(k + d - 2) >> 1] : -1;
      const rightX = k < d ? prev[(k + d) >> 1] : -1;
      const candRightX = leftX >= 0 && leftX < n ? leftX + 1 : -1;
      const candDownX = rightX >= 0 && rightX - k <= m ? rightX : -1;
      if (candRightX < 0 && candDownX < 0) return out;
      const down = candDownX >= candRightX;
      const prevX = down ? rightX : leftX;
      const prevK = down ? k + 1 : k - 1;
      const prevY = prevX - prevK;
      const snakeStartY = down ? prevY + 1 : prevY;
      while (x > prevX && y > snakeStartY) {
        x -= 1;
        y -= 1;
        localMap[y] = x;
      }
      if (down) {
        y = prevY;
      } else {
        x = prevX;
      }
    }
    while (x > 0 && y > 0) {
      x -= 1;
      y -= 1;
      localMap[y] = x;
    }
  }

  for (let j = 0; j < m; j += 1) {
    const mapped = localMap[j];
    if (mapped !== null) out[prefix + j] = prefix + mapped;
  }
  return out;
}

/** Align disk blame line entries to the current editor lines; inserted/modified lines become uncommitted. */
export function alignBlameLineMap(
  baseLines: readonly string[],
  currentLines: readonly string[],
  baseEntries: readonly (BlameLineEntry | null)[],
): (BlameLineEntry | null)[] {
  const matches = computeLineMatches(baseLines, currentLines);
  return currentLines.map((_, idx) => {
    const baseIdx = matches[idx];
    if (baseIdx !== null) return baseEntries[baseIdx] ?? null;
    const lineNumber = idx + 1;
    return {
      range: {
        startLine: lineNumber,
        lineCount: 1,
        author: "",
        authorTime: 0,
        hash: "",
        summary: "",
      },
      committed: false,
      dateLabel: "",
      authorLabel: "",
      heatLevel: -1,
    };
  });
}
