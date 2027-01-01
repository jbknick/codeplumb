import { describe, expect, it } from "vitest";
import { type Box, type Pt, routeAround, segmentHitsBox } from "./route.ts";

/** The plain search the fast one must agree with: Dijkstra over every free corner, every segment against every box. */
function plainRoute(start: Pt, end: Pt, boxes: Box[]): number {
  const free = (p: Pt, q: Pt) => !boxes.some((b) => segmentHitsBox(p, q, b));
  if (free(start, end)) return cost([start, end]);
  const corners = boxes.flatMap((b): Pt[] => [
    [b.x0, b.y0],
    [b.x1, b.y0],
    [b.x1, b.y1],
    [b.x0, b.y1],
  ]);
  const inside = (c: Pt) =>
    boxes.some((o) => c[0] > o.x0 + 0.5 && c[0] < o.x1 - 0.5 && c[1] > o.y0 + 0.5 && c[1] < o.y1 - 0.5);
  const nodes = [start, end, ...corners.filter((c) => !inside(c))];
  const dist = nodes.map((_, i) => (i === 0 ? 0 : Number.POSITIVE_INFINITY));
  const todo = new Set(nodes.keys());
  while (todo.size > 0) {
    const u = [...todo].reduce((a, b) => ((dist[b] as number) < (dist[a] as number) ? b : a));
    todo.delete(u);
    if (dist[u] === Number.POSITIVE_INFINITY) break;
    for (const v of todo)
      if (free(nodes[u] as Pt, nodes[v] as Pt))
        dist[v] = Math.min(dist[v] as number, (dist[u] as number) + cost([nodes[u] as Pt, nodes[v] as Pt]));
  }
  return dist[1] === Number.POSITIVE_INFINITY ? cost([start, end]) : (dist[1] as number);
}

const cost = (path: Pt[]): number =>
  path.slice(1).reduce((sum, q, i) => {
    const p = path[i] as Pt;
    return sum + Math.hypot(q[0] - p[0], q[1] - p[1]) + 12;
  }, 0);

describe("routeAround", () => {
  it("finds a path as short as a search of every corner does", () => {
    let seed = 7;
    const rnd = (n: number): number => {
      seed = (seed * 48271) % 2147483647;
      return (seed / 2147483647) * n;
    };
    for (let k = 0; k < 60; k++) {
      const boxes = Array.from({ length: 4 + Math.floor(rnd(30)) }, (): Box => {
        const x0 = rnd(2000);
        const y0 = rnd(1200);
        return { x0, y0, x1: x0 + 60 + rnd(250), y1: y0 + 40 + rnd(160) };
      });
      const start: Pt = [rnd(2000), rnd(1200)];
      const end: Pt = [rnd(2000), rnd(1200)];
      expect(cost(routeAround(start, end, boxes))).toBeCloseTo(plainRoute(start, end, boxes), 6);
    }
  });

  it("runs straight when an end is inside a box, and when the shared effort is used up", () => {
    const wall: Box = { x0: 100, y0: 0, x1: 120, y1: 200 };
    const around = routeAround([0, 100], [300, 100], [wall]);
    expect(around.length).toBeGreaterThan(2);
    expect(routeAround([110, 100], [300, 100], [wall])).toEqual([
      [110, 100],
      [300, 100],
    ]);
    const effort = { left: 50 };
    expect(routeAround([0, 100], [300, 100], [wall], effort)).toEqual(around);
    expect(effort.left).toBeLessThan(50);
    expect(routeAround([0, 100], [300, 100], [wall], { left: 0 })).toEqual([
      [0, 100],
      [300, 100],
    ]);
  });
});
