import type { ChangeSet, Collision } from "@codeplumb/protocol";
import { collisions } from "./collisions.js";
import { deepCollisionsOn } from "./visible.js";

// Which open pull requests should wait for which (`codeplumb team landing-order`, the Action's landing order check).
// Pure: plain data in, plain data out. The rule itself is `collisions` and its land-first advice.

/** A pull request that should land before the one that waits for it. Node ids are untrusted text. */
export interface LandingBlocker {
  pr: number;
  /** At most 5 of the shared nodes; `nodes_total` counts all of them. */
  nodes: string[];
  nodes_total: number;
  reason: NonNullable<Collision["land_first_reason"]>;
}

export interface LandingPull {
  pr: number;
  waits_for: LandingBlocker[];
}

export interface LandingOrderAnswer {
  /** False when deep collisions are off for the repo; `pulls` is then empty. */
  available: boolean;
  /** Every open pull request change set, by number, also those that wait for nothing. */
  pulls: LandingPull[];
}

/**
 * For each open pull request change set (`source` `pr`, state `in_review`): every other one it has a `direct` collision
 * with that should land first and has another owner. Branches, sessions and a person's own pull requests never block.
 * The winner of a `direct` collision follows one fixed order (radius size, age, id), so there is no cycle.
 */
export function landingOrder(
  sets: ChangeSet[],
  features: ReadonlySet<string> | undefined,
): LandingOrderAnswer {
  if (!deepCollisionsOn(features)) return { available: false, pulls: [] };
  const open = sets.filter((cs) => cs.source === "pr" && cs.state === "in_review" && cs.pr !== undefined);
  const prOf = new Map(open.map((cs) => [cs.id, cs.pr as number]));
  const waits = new Map<number, LandingBlocker[]>();
  for (const pr of prOf.values()) waits.set(pr, []);
  for (const c of collisions(open)) {
    if (c.tier !== "direct" || c.own === true) continue;
    if (c.land_first === undefined || c.land_first_reason === undefined) continue;
    const first = prOf.get(c.land_first);
    const waiting = prOf.get(c.land_first === c.a ? c.b : c.a);
    if (first === undefined || waiting === undefined) continue;
    waits.get(waiting)?.push({
      pr: first,
      nodes: c.nodes,
      nodes_total: c.nodes_total,
      reason: c.land_first_reason,
    });
  }
  return {
    available: true,
    pulls: [...waits]
      .sort(([a], [b]) => a - b)
      .map(([pr, waits_for]) => ({ pr, waits_for: waits_for.sort((a, b) => a.pr - b.pr) })),
  };
}
