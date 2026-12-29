// The Plan layer on the map (spec section 11): the tiles of the planned area, filled by confidence in three steps, and
// a ring for each tier of its blast radius around them.
import type { EstimateDetail } from "../api.ts";
import { confidenceStep, type PlanTile } from "../views/planModel.ts";
import type { Rect } from "./types.ts";

const TILE_MS = 150;
const STAGGER_MS = 20;
const RING_MS = 250;
const RING_STAGGER_MS = 60;
const MOVE_MS = 200;
const FILL = { 1: 0.1, 2: 0.24, 3: 0.42 } as const;
/** Per tier (direct, potential, reachable): radius as a share of the area's half diagonal, its floor, dash, opacity. */
const RINGS = [
  { share: 0.3, min: 36, dash: [], alpha: 1 },
  { share: 0.52, min: 62, dash: [6, 5], alpha: 0.6 },
  { share: 0.75, min: 88, dash: [3, 5], alpha: 0.35 },
] as const;

export interface PlanPaint {
  tiles: PlanTile[];
  /** The tiles the rings were around before the last edit: the rings move from there to the new ones. */
  from: PlanTile[];
  /** Nodes per tier; a tier with none has no ring. */
  counts: readonly [number, number, number];
  tileAlpha(index: number): number;
  ringIn(tier: number): number;
  move(): number;
  animating(): boolean;
}

const clamp = (v: number): number => Math.max(0, Math.min(1, v));
const easeOut = (t: number): number => 1 - (1 - t) ** 3;

/** When each tile of the estimate on screen came in; another estimate starts over. */
export interface PlanMemory {
  planId: string;
  since: Map<number, number>;
  ringsAt: number;
  tiles: PlanTile[];
}

export function planPaint(
  memory: PlanMemory | null,
  detail: EstimateDetail,
  tiles: PlanTile[],
): { paint: PlanPaint; memory: PlanMemory } {
  const reduce =
    typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const now = performance.now();
  const same = memory?.planId === detail.estimate.plan_id ? memory : null;
  const since = new Map<number, number>();
  let added = 0;
  for (const t of tiles) since.set(t.index, same?.since.get(t.index) ?? now + added++ * STAGGER_MS);
  const ringsAt = same?.ringsAt ?? now;
  const t = (start: number, ms: number): number =>
    reduce ? 1 : easeOut(clamp((performance.now() - start) / ms));
  const { direct, potential, reachable } = detail.radius;
  const last = Math.max(
    now + MOVE_MS,
    ringsAt + 2 * RING_STAGGER_MS + RING_MS,
    ...[...since.values()].map((s) => s + TILE_MS),
  );
  const paint: PlanPaint = {
    tiles,
    from: same?.tiles ?? tiles,
    counts: [direct, potential, reachable],
    tileAlpha: (index) => t(since.get(index) ?? now, TILE_MS),
    ringIn: (tier) => t(ringsAt + tier * RING_STAGGER_MS, RING_MS),
    move: () => t(now, MOVE_MS),
    animating: () => !reduce && performance.now() < last,
  };
  return { paint, memory: { planId: detail.estimate.plan_id, since, ringsAt, tiles } };
}

/** The circle the rings share: the middle of the tiles and half the diagonal of the box around them. */
function circle(rects: readonly Rect[]): { x: number; y: number; r: number } | null {
  if (rects.length === 0) return null;
  const left = Math.min(...rects.map((r) => r.x));
  const top = Math.min(...rects.map((r) => r.y));
  const w = Math.max(...rects.map((r) => r.x + r.w)) - left;
  const h = Math.max(...rects.map((r) => r.y + r.h)) - top;
  return { x: left + w / 2, y: top + h / 2, r: Math.hypot(w, h) / 2 };
}

const inside = (a: Rect, b: Rect): boolean =>
  a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h;

export interface PlanDrawn {
  tiles: (Rect & { index: number; confidence: number; step: 1 | 2 | 3; labelled: boolean })[];
  rings: number;
}

export function drawPlanLayer(
  ctx: CanvasRenderingContext2D,
  plan: PlanPaint,
  rectOfTile: (index: number) => Rect,
  colours: { accent: string; text: string; surface: string },
  label: (index: number) => string,
  font: string,
): PlanDrawn {
  const drawn: PlanDrawn = { tiles: [], rings: 0 };
  ctx.save();
  ctx.fillStyle = colours.accent;
  ctx.strokeStyle = colours.accent;
  const to = circle(plan.tiles.map((t) => rectOfTile(t.index)));
  const from = circle(plan.from.map((t) => rectOfTile(t.index))) ?? to;
  if (to && from) {
    const k = plan.move();
    const mix = (a: number, b: number) => a + (b - a) * k;
    const at = { x: mix(from.x, to.x), y: mix(from.y, to.y), r: mix(from.r, to.r) };
    RINGS.forEach((ring, tier) => {
      const p = plan.ringIn(tier);
      if (!plan.counts[tier] || p <= 0) return;
      ctx.globalAlpha = ring.alpha * p;
      ctx.lineWidth = 1.5;
      ctx.setLineDash([...ring.dash]);
      ctx.beginPath();
      ctx.arc(at.x, at.y, Math.max(ring.min, at.r * ring.share) * (0.8 + 0.2 * p), 0, Math.PI * 2);
      ctx.stroke();
      drawn.rings++;
    });
  }
  ctx.textBaseline = "alphabetic";
  ctx.textAlign = "left";
  ctx.lineJoin = "round";
  const rects = plan.tiles.map((t) => rectOfTile(t.index));
  const text = (i: number): string => {
    const t = plan.tiles[i] as { index: number; confidence: number };
    return `${label(t.index)} · ${t.confidence.toFixed(2)}`;
  };
  ctx.font = `700 11px ${font}`;
  const fits = rects.map((r, i) => r.h >= 22 && ctx.measureText(text(i)).width <= r.w - 10);
  for (const [i, { index, confidence }] of plan.tiles.entries()) {
    const r = rects[i] as Rect;
    const step = confidenceStep(confidence);
    const a = plan.tileAlpha(index);
    const tile = { index, confidence, step, labelled: false, ...r };
    drawn.tiles.push(tile);
    ctx.globalAlpha = FILL[step] * a;
    ctx.fillStyle = colours.accent;
    ctx.fillRect(r.x, r.y, r.w, r.h);
    ctx.globalAlpha = (step === 1 ? 0.45 : 0.9) * a;
    ctx.lineWidth = 2;
    ctx.strokeStyle = colours.accent;
    ctx.setLineDash(step === 1 ? [5, 4] : []);
    ctx.strokeRect(r.x + 1, r.y + 1, Math.max(1, r.w - 2), Math.max(1, r.h - 2));
    ctx.setLineDash([]);
    // A tile around another labeled one (a file around one of its functions) would print over that label.
    ctx.font = `700 11px ${font}`;
    if (!fits[i] || rects.some((o, j) => j !== i && fits[j] && inside(o, r))) continue;
    tile.labelled = true;
    ctx.globalAlpha = a;
    ctx.lineWidth = 4;
    ctx.strokeStyle = colours.surface;
    ctx.strokeText(text(i), r.x + 6, r.y + r.h - 8);
    ctx.fillStyle = colours.text;
    ctx.fillText(text(i), r.x + 6, r.y + r.h - 8);
  }
  ctx.restore();
  return drawn;
}
