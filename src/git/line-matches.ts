const MAX_ALIGN_LINES = 25_000;
const MAX_ALIGN_EDITS = 1_600;

/** Map new lines to unchanged old lines. Preserve the cheap prefix/suffix mapping
 * even when the middle exceeds the bounded Myers search budget. */
export function computeLineMatches(a: readonly string[], b: readonly string[]) {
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
  if (n === 0 || m === 0) return { matches: out, complete: true };
  if (n + m > MAX_ALIGN_LINES) return { matches: out, complete: false };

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
  if (solvedD < 0) return { matches: out, complete: false };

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
      if (candRightX < 0 && candDownX < 0) return { matches: out, complete: false };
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
  return { matches: out, complete: true };
}
