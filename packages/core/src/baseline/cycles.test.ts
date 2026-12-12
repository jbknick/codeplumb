import { describe, expect, it } from "vitest";
import { catchKey } from "../catchlog/log.js";
import type { ImportAdjacency } from "../rules/cycles.js";
import { cycleComponents, cycleKey } from "./cycles.js";

const graph =
  (edges: Record<string, string[]>): ImportAdjacency =>
  (ids) => {
    const out = new Map<string, string[]>();
    for (const id of ids) if (edges[id]) out.set(id, edges[id]);
    return out;
  };

const adj = graph({
  "file:r:z.ts": ["file:r:y.ts"],
  "file:r:y.ts": ["file:r:z.ts"],
  "file:r:a.ts": ["file:r:b.ts"],
  "file:r:b.ts": ["file:r:c.ts"],
  "file:r:c.ts": ["file:r:a.ts"],
  "file:r:d.ts": ["file:r:a.ts"],
});
const ALL = ["file:r:a.ts", "file:r:b.ts", "file:r:c.ts", "file:r:d.ts", "file:r:y.ts", "file:r:z.ts"];

describe("cycleComponents", () => {
  it("returns both components, sorted, and not an acyclic file", () => {
    expect(cycleComponents(adj, ALL)).toEqual([
      ["file:r:a.ts", "file:r:b.ts", "file:r:c.ts"],
      ["file:r:y.ts", "file:r:z.ts"],
    ]);
  });

  it("keeps only the components that hold a seed", () => {
    expect(cycleComponents(adj, ["file:r:z.ts"])).toEqual([["file:r:y.ts", "file:r:z.ts"]]);
    expect(cycleComponents(adj, ["file:r:d.ts"])).toEqual([]);
  });
});

describe("cycleKey", () => {
  it("equals the catch-log key of the cycle for a 2-file component", () => {
    expect(cycleKey(["b.ts", "a.ts"])).toBe(catchKey("cycle", "a.ts", "a.ts|b.ts"));
  });

  it("changes when a file joins the component", () => {
    expect(cycleKey(["a.ts", "b.ts", "c.ts"])).not.toBe(cycleKey(["a.ts", "b.ts"]));
    expect(cycleKey(["a.ts", "b.ts"])).toBe(cycleKey(["b.ts", "a.ts"]));
  });
});
