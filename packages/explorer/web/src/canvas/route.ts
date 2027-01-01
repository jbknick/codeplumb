// Shortest paths around boxes (a visibility graph over the boxes' corners). Used for the links the layered
// placement does not route itself: declared-only workspace dependencies.
export type Pt = [number, number];

export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** True when the segment p-q passes through the interior of the box (Liang-Barsky). */
export function segmentHitsBox(p: Pt, q: Pt, b: Box): boolean {
  let t0 = 0;
  let t1 = 1;
  const dx = q[0] - p[0];
  const dy = q[1] - p[1];
  const checks: [number, number][] = [
    [-dx, p[0] - b.x0],
    [dx, b.x1 - p[0]],
    [-dy, p[1] - b.y0],
    [dy, b.y1 - p[1]],
  ];
  for (const [pk, qk] of checks) {
    if (pk === 0) {
      if (qk <= 0) return false;
    } else {
      const r = qk / pk;
      if (pk < 0) {
        if (r > t1) return false;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return false;
        if (r < t1) t1 = r;
      }
    }
  }
  return t1 - t0 > 1e-6 && t0 < 1 && t1 > 0;
}

/** Whether a segment passes through one of `boxes`: a grid over them names the few that lie along the segment. */
function segmentTest(boxes: readonly Box[]): (p: Pt, q: Pt) => boolean {
  if (boxes.length < 12) return (p, q) => boxes.some((b) => segmentHitsBox(p, q, b));
  let x0 = Number.POSITIVE_INFINITY;
  let y0 = Number.POSITIVE_INFINITY;
  let x1 = Number.NEGATIVE_INFINITY;
  let y1 = Number.NEGATIVE_INFINITY;
  for (const b of boxes) {
    x0 = Math.min(x0, b.x0);
    y0 = Math.min(y0, b.y0);
    x1 = Math.max(x1, b.x1);
    y1 = Math.max(y1, b.y1);
  }
  const cell = Math.max(1, Math.sqrt(((x1 - x0) * (y1 - y0)) / boxes.length));
  const cols = Math.floor((x1 - x0) / cell) + 1;
  const rows = Math.floor((y1 - y0) / cell) + 1;
  const colOf = (x: number): number => Math.max(0, Math.min(cols - 1, Math.floor((x - x0) / cell)));
  const rowOf = (y: number): number => Math.max(0, Math.min(rows - 1, Math.floor((y - y0) / cell)));
  const cells: Box[][] = Array.from({ length: cols * rows }, () => []);
  for (const b of boxes)
    for (let r = rowOf(b.y0); r <= rowOf(b.y1); r++)
      for (let c = colOf(b.x0); c <= colOf(b.x1); c++) (cells[r * cols + c] as Box[]).push(b);
  return (p, q) => {
    const dx = q[0] - p[0];
    const dy = q[1] - p[1];
    const from = colOf(p[0]);
    const to = colOf(q[0]);
    const step = to >= from ? 1 : -1;
    for (let c = from; ; c += step) {
      // The part of the segment in this column of cells, and the rows it spans there (the outer columns are open).
      let t0 = 0;
      let t1 = 1;
      if (from !== to) {
        const left = (x0 + c * cell - p[0]) / dx;
        const right = (x0 + (c + 1) * cell - p[0]) / dx;
        if (c !== from) t0 = Math.max(0, Math.min(left, right));
        if (c !== to) t1 = Math.min(1, Math.max(left, right));
      }
      const ya = p[1] + dy * t0;
      const yb = p[1] + dy * t1;
      // A hair wider than the exact rows: rounding must not skip a box at a cell's edge.
      const r1 = rowOf(Math.max(ya, yb) + 0.01);
      for (let r = rowOf(Math.min(ya, yb) - 0.01); r <= r1; r++)
        for (const b of cells[r * cols + c] as Box[]) if (segmentHitsBox(p, q, b)) return true;
      if (c === to) return false;
    }
  };
}

/**
 * Shortest path from `start` to `end` that stays out of `boxes`. Returns the straight segment when nothing is in
 * the way. A small per-bend penalty prefers fewer turns over marginally shorter paths.
 *
 * A map can hold hundreds of boxes and links, and a segment is tested against every box: so the search heads for `end`
 * (A* with the straight distance, which never overestimates), and a segment is tested only when it would shorten a
 * path, against the boxes along its way. `effort.left` is the number of corners the searches that share it may still
 * visit: with none left the answer is the straight segment.
 */
export function routeAround(start: Pt, end: Pt, boxes: Box[], effort?: { left: number }): Pt[] {
  const blocked = segmentTest(boxes);
  if (!blocked(start, end)) return [start, end];
  const buried = (c: Pt): boolean =>
    boxes.some((o) => c[0] > o.x0 + 0.5 && c[0] < o.x1 - 0.5 && c[1] > o.y0 + 0.5 && c[1] < o.y1 - 0.5);
  // An end inside a box (neighbors closer than the room kept around them) has no path: every segment to it is blocked.
  if (buried(start) || buried(end)) return [start, end];
  const nodes: Pt[] = [start, end];
  for (const b of boxes) nodes.push([b.x0, b.y0], [b.x1, b.y0], [b.x1, b.y1], [b.x0, b.y1]);
  const n = nodes.length;
  const dist = new Float64Array(n).fill(Number.POSITIVE_INFINITY);
  const ahead = Float64Array.from(nodes, (p) => Math.hypot(end[0] - p[0], end[1] - p[1]));
  const prev = new Int32Array(n).fill(-1);
  const done = new Uint8Array(n);
  // A corner inside another box is no place to turn. Asked once per corner, and only for a corner the search reaches.
  const open = new Int8Array(n).fill(-1);
  open[0] = 1;
  open[1] = 1;
  const usable = (v: number): boolean => {
    if (open[v] === -1) open[v] = buried(nodes[v] as Pt) ? 0 : 1;
    return open[v] === 1;
  };
  dist[0] = 0;
  for (let step = 0; step < n; step++) {
    let u = -1;
    let least = Number.POSITIVE_INFINITY;
    for (let i = 0; i < n; i++) {
      const f = (dist[i] as number) + (ahead[i] as number);
      if (!done[i] && f < least) {
        u = i;
        least = f;
      }
    }
    if (u === -1) break;
    done[u] = 1;
    if (u === 1) break;
    if (effort && effort.left-- <= 0) return [start, end];
    const pu = nodes[u] as Pt;
    for (let v = 0; v < n; v++) {
      if (done[v]) continue;
      const pv = nodes[v] as Pt;
      const d = (dist[u] as number) + Math.hypot(pv[0] - pu[0], pv[1] - pu[1]) + 12;
      // No shorter than the path `v` has, or than the one `end` has: nothing to test.
      if (d >= (dist[v] as number) || d + (ahead[v] as number) >= (dist[1] as number)) continue;
      if (!usable(v) || blocked(pu, pv)) continue;
      dist[v] = d;
      prev[v] = u;
    }
  }
  if (prev[1] === -1) return [start, end];
  const path: Pt[] = [];
  for (let cur = 1; cur !== -1; cur = prev[cur] as number) path.push(nodes[cur] as Pt);
  return path.reverse();
}
