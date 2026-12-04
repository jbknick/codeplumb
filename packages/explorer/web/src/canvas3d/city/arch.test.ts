// @vitest-environment node
import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { trimArchEnd } from "./arch.ts";
import type { V3 } from "./model.ts";

const v = (x: number, y: number, z: number): V3 => ({ x, y, z });
const dist = (a: V3, b: V3): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

/** Builds the tube the city scene builds; throws the way the scene did on a one-point curve. */
function tubeOf(cut: V3[]): THREE.TubeGeometry {
  const curve = new THREE.CatmullRomCurve3(
    cut.map((p) => new THREE.Vector3(p.x, p.y, p.z)),
    false,
    "centripetal",
  );
  return new THREE.TubeGeometry(curve, 24, 0.2, 8, false);
}

function expectDrawable(cut: V3[]): void {
  expect(cut.length).toBeGreaterThanOrEqual(2);
  for (let i = 1; i < cut.length; i++) expect(dist(cut[i - 1] as V3, cut[i] as V3)).toBeGreaterThan(0);
  const geo = tubeOf(cut);
  const pos = geo.getAttribute("position").array;
  expect(Array.from(pos).every(Number.isFinite)).toBe(true);
}

describe("trimArchEnd", () => {
  it("keeps the long arch's look: tail inside the head dropped, tube ends at the head's base", () => {
    const pts = Array.from({ length: 21 }, (_, i) => v(i * 10, 40 * Math.sin((Math.PI * i) / 20), 0));
    const r = trimArchEnd(pts, 12);
    expect(r).not.toBeNull();
    if (!r) return;
    expect(r.headH).toBe(12);
    expect(r.cut[0]).toEqual(pts[0]);
    const end = pts[20] as V3;
    expect(dist(r.cut[r.cut.length - 1] as V3, end)).toBeCloseTo(12 * 0.9, 6);
    expect(Math.hypot(r.tangent.x, r.tangent.y, r.tangent.z)).toBeCloseTo(1, 9);
    expectDrawable(r.cut);
  });

  it("a short arch whose every point lies within the head still gets a tube (crashed City mode)", () => {
    // Adjacent tiny districts: the whole arch is shorter than the head the scene asks for.
    const pts = Array.from({ length: 11 }, (_, i) => v(i * 0.3, 0.5 * Math.sin((Math.PI * i) / 10), 0));
    const r = trimArchEnd(pts, 12);
    expect(r).not.toBeNull();
    if (!r) return;
    expect(r.headH).toBeLessThan(12);
    expect(r.cut[0]).toEqual(pts[0]);
    expectDrawable(r.cut);
  });

  it("an arch that loops back to its start (zero-length route) is drawable", () => {
    const pts = Array.from({ length: 11 }, (_, i) => v(5, 3 * Math.sin((Math.PI * i) / 10), 5));
    const r = trimArchEnd(pts, 40);
    expect(r).not.toBeNull();
    if (!r) return;
    expect(Number.isFinite(r.tangent.x + r.tangent.y + r.tangent.z)).toBe(true);
    expectDrawable(r.cut);
  });

  it("drops duplicate points and tolerates an end equal to the point two before it", () => {
    const pts = [v(0, 0, 0), v(0, 0, 0), v(1, 1, 0), v(2, 0, 0), v(2, 0, 0), v(3, 1, 0), v(2, 0, 0)];
    const r = trimArchEnd(pts, 0.5);
    expect(r).not.toBeNull();
    if (!r) return;
    expect(Number.isFinite(r.tangent.x + r.tangent.y + r.tangent.z)).toBe(true);
    expectDrawable(r.cut);
  });

  it("returns null when there is nothing to draw", () => {
    expect(trimArchEnd([], 5)).toBeNull();
    expect(trimArchEnd([v(1, 2, 3)], 5)).toBeNull();
    expect(trimArchEnd([v(1, 2, 3), v(1, 2, 3), v(1, 2, 3)], 5)).toBeNull();
  });
});
