import type { ChangeSet, RadiusEntry } from "@codeplumb/protocol";
import { describe, expect, it } from "vitest";
import { changeSet, REPO } from "./cacheTestkit.js";
import { type LandingOrderAnswer, landingOrder } from "./landingOrder.js";

const node = (name: string) => `sym:${REPO}:src/${name}.ts#${name}`;
const radius = (n: number): RadiusEntry[] =>
  Array.from({ length: n }, (_, i) => ({ id: node(`far${i}`), hop: 1, tier: "direct", via_hub: false }));
/** Pull request `n` of its own owner, changing `nodes`, with `size` radius entries. */
const cs = (n: number, nodes: string[], size = 0, patch: Partial<ChangeSet> = {}): ChangeSet =>
  changeSet(n, { nodes: nodes.map(node), radius: radius(size), owner: `dev-${n}`, ...patch });

const waits = (answer: LandingOrderAnswer): Record<number, number[]> =>
  Object.fromEntries(answer.pulls.map((p) => [p.pr, p.waits_for.map((b) => b.pr)]));

describe("landingOrder", () => {
  it("makes a pull request wait for the ones that should land first", () => {
    const answer = landingOrder([cs(3, ["x", "y"], 5), cs(1, ["x"], 1), cs(2, ["y"], 2)], undefined);
    expect(waits(answer)).toEqual({ 1: [], 2: [], 3: [1, 2] });
    expect(answer.available).toBe(true);
    expect(answer.pulls.map((p) => p.pr)).toEqual([1, 2, 3]);
    expect(answer.pulls[2]?.waits_for[0]).toEqual({
      pr: 1,
      nodes: [node("x")],
      nodes_total: 1,
      reason: "smaller_radius",
    });
  });

  it("uses the opening date on a tie", () => {
    const early = cs(2, ["x"], 0, { created_at: "2026-11-01T00:00:00.000Z" });
    const late = cs(1, ["x"], 0, { created_at: "2026-11-02T00:00:00.000Z" });
    const answer = landingOrder([late, early], undefined);
    expect(waits(answer)).toEqual({ 1: [2], 2: [] });
    expect(answer.pulls[0]?.waits_for[0]?.reason).toBe("older");
  });

  it("never blocks on a branch, a session, a person's own pull request or a potential collision", () => {
    const mine = cs(1, ["x"], 9);
    const branch = cs(2, ["x"], 0, { id: `cs:branch:${REPO}:feat/b`, source: "branch", ref: "feat/b" });
    const session = cs(3, ["x"], 0, {
      id: `cs:session:${REPO}:000000000003`,
      source: "session",
      state: "in_progress",
      ref: "000000000003",
    });
    const own = cs(4, ["x"], 0, { owner: "DEV-1" });
    const potential = cs(5, ["far0"], 0);
    const merged = cs(6, ["x"], 0, { state: "merged" });
    expect(waits(landingOrder([mine, branch, session, own, potential, merged], undefined))).toEqual({
      1: [],
      4: [],
      5: [],
    });
  });

  it("is not available with deep collisions off", () => {
    const sets = [cs(1, ["x"]), cs(2, ["x"])];
    expect(landingOrder(sets, new Set())).toEqual({ available: false, pulls: [] });
    expect(landingOrder(sets, new Set(["deep_collisions"])).available).toBe(true);
  });

  it("finds no cycle in random change sets, and the answer does not depend on input order", () => {
    let seed = 7;
    const random = (n: number): number => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % n;
    };
    for (let round = 0; round < 300; round++) {
      const sets = Array.from({ length: 2 + random(7) }, (_, i) =>
        cs(i + 1, [`n${random(4)}`, `n${random(4)}`, `far${random(3)}`], random(3), {
          owner: `dev-${random(4)}`,
          created_at: `2026-11-0${1 + random(3)}T00:00:00.000Z`,
        }),
      );
      const answer = landingOrder(sets, undefined);
      const shuffled = [...sets].sort(() => random(3) - 1);
      expect(landingOrder(shuffled, undefined)).toEqual(answer);

      const edges = waits(answer);
      const state = new Map<number, "open" | "done">();
      const cyclic = (pr: number): boolean => {
        if (state.get(pr) === "done") return false;
        if (state.get(pr) === "open") return true;
        state.set(pr, "open");
        if ((edges[pr] ?? []).some(cyclic)) return true;
        state.set(pr, "done");
        return false;
      };
      expect(answer.pulls.some((p) => cyclic(p.pr))).toBe(false);
    }
  });
});
