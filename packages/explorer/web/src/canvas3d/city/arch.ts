// Pure geometry for an arch's end: where the tube stops and the arrowhead sits. Kept free of three.js so the
// degenerate cases (short arches between tiny or adjacent districts) can be tested in node.
import type { V3 } from "./model.ts";

/** Two points closer than this are treated as the same point. */
const EPS = 1e-6;
/** The head never takes more than this share of the arch's length. */
const MAX_HEAD_SHARE = 0.45;
/** The tube stops this far (as a share of the head height) before the tip. */
const TUBE_STOP = 0.9;

export interface ArchEnd {
  /** The tube's points: always starts at the arch's first point and holds at least two distinct points. */
  cut: V3[];
  /** Unit direction the head points along (towards the arch's last point). */
  tangent: V3;
  /** Head height after clamping to the arch's length. */
  headH: number;
}

const dist = (a: V3, b: V3): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

/**
 * Trims the end of an arch so the tube stops at the base of its arrowhead. The head height is clamped to a share
 * of the arch's length, the first point is always kept, and duplicate points are dropped, so a short arch still
 * gets a tube and a head. Returns null when the arch has fewer than two distinct points (nothing to draw).
 */
export function trimArchEnd(raw: readonly V3[], headH: number): ArchEnd | null {
  const pts: V3[] = [];
  for (const p of raw) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) continue;
    const prev = pts[pts.length - 1];
    if (!prev || dist(prev, p) > EPS) pts.push(p);
  }
  if (pts.length < 2) return null;
  let length = 0;
  for (let i = 1; i < pts.length; i++) length += dist(pts[i - 1] as V3, pts[i] as V3);
  const h = Math.max(0, Math.min(headH, length * MAX_HEAD_SHARE));
  const end = pts[pts.length - 1] as V3;
  // Direction into the tip: from a point a little before the end, or the previous point when that one coincides
  // with the end (an arch that loops back); consecutive points are distinct, so the length is never zero.
  let from = pts[Math.max(0, pts.length - 3)] as V3;
  if (dist(end, from) <= EPS) from = pts[pts.length - 2] as V3;
  const d = dist(end, from);
  const tangent = { x: (end.x - from.x) / d, y: (end.y - from.y) / d, z: (end.z - from.z) / d };
  const stop = h * TUBE_STOP;
  // Drop the tail that lies inside the head; the first point always stays.
  let k = pts.length - 2;
  while (k > 0 && dist(pts[k] as V3, end) < stop) k--;
  const cut = pts.slice(0, k + 1);
  const base = { x: end.x - tangent.x * stop, y: end.y - tangent.y * stop, z: end.z - tangent.z * stop };
  if (dist(cut[cut.length - 1] as V3, base) > EPS) cut.push(base);
  // The base fell on the first point: keep the plain segment to the tip instead.
  if (cut.length < 2) cut.push(end);
  if (dist(cut[0] as V3, cut[cut.length - 1] as V3) <= EPS && cut.length === 2) return null;
  return { cut, tangent, headH: h };
}
