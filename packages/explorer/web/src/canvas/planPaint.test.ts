import { describe, expect, it } from "vitest";
import { drawPlanLayer, type PlanPaint } from "./planPaint.ts";
import type { Rect } from "./types.ts";

/** A canvas context that records the text it is asked to draw; everything else does nothing. */
function recorder() {
  const texts: string[] = [];
  const own: Record<string, unknown> = {
    fillText: (text: string) => texts.push(text),
    measureText: (text: string) => ({ width: text.length * 6 }),
  };
  const ctx = new Proxy(own, {
    get: (target, key: string) => (key in target ? target[key] : () => {}),
  }) as unknown as CanvasRenderingContext2D;
  return { ctx, texts };
}

const paint = (tiles: PlanPaint["tiles"]): PlanPaint => ({
  tiles,
  from: tiles,
  counts: [1, 0, 0],
  tileAlpha: () => 1,
  ringIn: () => 1,
  move: () => 1,
  animating: () => false,
});
const colours = { accent: "#000", text: "#000", surface: "#fff" };

describe("plan layer labels", () => {
  it("leaves out the label of a tile that holds another tile of the area", () => {
    const rects: Rect[] = [
      { x: 0, y: 0, w: 300, h: 200 },
      { x: 4, y: 20, w: 292, h: 176 },
      { x: 400, y: 0, w: 200, h: 100 },
    ];
    const names = ["slug.ts", "slugify", "date.ts"];
    const { ctx, texts } = recorder();
    const drawn = drawPlanLayer(
      ctx,
      paint([
        { index: 0, confidence: 0.31 },
        { index: 1, confidence: 0.86 },
        { index: 2, confidence: 0.5 },
      ]),
      (i) => rects[i] as Rect,
      colours,
      (i) => names[i] as string,
      "sans-serif",
    );
    expect(texts).toEqual(["slugify · 0.86", "date.ts · 0.50"]);
    expect(drawn.tiles.map((t) => t.labelled)).toEqual([false, true, true]);
    expect(drawn.rings).toBe(1);
  });

  it("labels the outer tile when the one inside is too small for its own", () => {
    const rects: Rect[] = [
      { x: 0, y: 0, w: 300, h: 200 },
      { x: 4, y: 20, w: 30, h: 12 },
    ];
    const { ctx, texts } = recorder();
    drawPlanLayer(
      ctx,
      paint([
        { index: 0, confidence: 0.31 },
        { index: 1, confidence: 0.86 },
      ]),
      (i) => rects[i] as Rect,
      colours,
      () => "slug.ts",
      "sans-serif",
    );
    expect(texts).toEqual(["slug.ts · 0.31"]);
  });
});
