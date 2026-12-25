import { describe, expect, it } from "vitest";
import { expectProportional } from "../testing/ratio.js";
import { type ImportAdjacency, newCycles } from "./cycles.js";

const graph =
  (edges: Record<string, string[]>): ImportAdjacency =>
  (ids) => {
    const out = new Map<string, string[]>();
    for (const id of ids) if (edges[id]) out.set(id, edges[id]);
    return out;
  };

describe("newCycles", () => {
  it("reports a cycle the batch adds", () => {
    const main = graph({ a: ["b"] });
    const working = graph({ a: ["b"], b: ["a"] });
    expect(newCycles(working, main, ["b"])).toEqual([{ files: ["b", "a"] }]);
  });

  it("reports nothing for a cycle the main layer already has", () => {
    const both = graph({ a: ["b"], b: ["a"] });
    expect(newCycles(both, both, ["a"])).toEqual([]);
  });

  it("reports a cycle that grows an existing one", () => {
    const main = graph({ a: ["b"], b: ["a"] });
    const working = graph({ a: ["b"], b: ["c"], c: ["a"] });
    expect(newCycles(working, main, ["c"])).toEqual([{ files: ["c", "a", "b"] }]);
  });

  it("reports the shortest cycle through the batch file, once per component", () => {
    const working = graph({ a: ["b", "c"], b: ["c", "a"], c: ["a"] });
    const found = newCycles(working, graph({}), ["a", "b", "c"]);
    expect(found).toHaveLength(1);
    expect(found[0]?.files).toHaveLength(2);
  });

  it("ignores cycles that hold no batch file and acyclic batches", () => {
    const working = graph({ x: ["y"], y: ["x"], a: ["x"] });
    expect(newCycles(working, graph({}), ["a"])).toEqual([]);
  });

  it("reports at most three cycles", () => {
    const edges: Record<string, string[]> = {};
    const batch: string[] = [];
    for (let i = 0; i < 5; i++) {
      edges[`a${i}`] = [`b${i}`];
      edges[`b${i}`] = [`a${i}`];
      batch.push(`a${i}`);
    }
    expect(newCycles(graph(edges), graph({}), batch)).toHaveLength(3);
  });

  it("finds a cycle in a synthetic 20k-file graph in time in proportion to its size", {
    timeout: 120_000,
    retry: 2,
  }, () => {
    const make = (N: number) => {
      const edges: Record<string, string[]> = {};
      for (let i = 0; i < N; i++) edges[`f${i}`] = [`f${(i + 1) % N}`, `f${(i * 7 + 3) % N}`];
      // The batch file closes a short loop at the head of a long chain.
      edges.f0 = ["f1", "f2"];
      edges.f2 = ["f0"];
      return graph(edges);
    };
    const found = newCycles(make(20_000), graph({}), ["f0"]);
    expect(found).toHaveLength(1);
    expect(found[0]?.files).toEqual(["f0", "f2"]);
    // `newCycles` reads at most `maxFiles` (5,000) files around the batch, so the two sizes stay under that cap.
    const [small, big] = [make(600), make(4800)];
    expectProportional(
      () => newCycles(small, graph({}), ["f0"]),
      () => newCycles(big, graph({}), ["f0"]),
      8,
    );
  });
});
