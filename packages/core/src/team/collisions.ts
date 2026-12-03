import type { ChangeSet, Collision, CollisionTier, RadiusEntry } from "@codeplumb/protocol";

// Whether two open change sets collide, and how strongly. Pure: plain data in, plain data out, nothing is read
// from disk, git or a network. Warn only; nothing here blocks anything.
//
// Known limit: the radius a client uploads is the engine's own, cut at 200 consumers per tier, so for a very wide
// change the `potential` and `reachable` tiers are lower bounds (a missed link is possible, a false one is not).

const MAX_NODES = 5;
const TIER_ORDER: Record<CollisionTier, number> = { direct: 0, potential: 1, reachable: 2 };

const byCode = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The change set's changed nodes as a set and its radius entries by node id. */
interface Index {
  nodes: Set<string>;
  radius: Map<string, RadiusEntry[]>;
}

function indexOf(cs: ChangeSet): Index {
  const radius = new Map<string, RadiusEntry[]>();
  for (const entry of cs.radius) {
    const list = radius.get(entry.id);
    if (list === undefined) radius.set(entry.id, [entry]);
    else list.push(entry);
  }
  return { nodes: new Set(cs.nodes), radius };
}

/** True when the pair is never compared: another repo or base branch, a change that is not open, or one change. */
function skipped(a: ChangeSet, b: ChangeSet): boolean {
  if (a.id === b.id || a.repo !== b.repo || a.base_branch !== b.base_branch) return true;
  if (a.state === "merged" || a.state === "proposed" || b.state === "merged" || b.state === "proposed")
    return true;
  if (a.head_ref === "" || a.head_ref !== b.head_ref) return false;
  // One head is one change, however many change sets describe it. A pull request and the branch of the same head
  // are one change (`ref` differs between them, so it is not compared). A session on that head is the unpushed part
  // of its owner's own change, so it is skipped against its owner's pull request, branch or session and compared
  // with another person's. Two sessions of one owner on one head are skipped too: a session change set is the diff
  // of its working tree, and two sessions of one owner on one branch almost always share one tree (two agents in one
  // checkout), so they are one change and every node would collide with itself. Known limit: one owner with two
  // clones on one branch is skipped as well. That is the one place an owner's own pair is left out.
  if (a.source !== "session" && b.source !== "session") return true;
  return ownerKey(a) === ownerKey(b);
}

/** A GitHub login compared as the engine compares it: trimmed and lower-cased. */
function ownerKey(cs: ChangeSet): string {
  return cs.owner.trim().toLowerCase();
}

/** What one radius entry is worth as evidence: `potential` or `reachable`, one tier lower through a hub. */
function evidenceOf(entry: RadiusEntry): { tier: "potential" | "reachable"; hub: boolean } {
  const near = entry.tier === "direct" || entry.tier === "potential";
  return { tier: near && !entry.via_hub ? "potential" : "reachable", hub: entry.via_hub };
}

/** The best evidence one changed node has in `radius`: the nearer tier, and an entry not through a hub on a tie. */
function bestEvidence(entries: RadiusEntry[]): { tier: "potential" | "reachable"; hub: boolean } {
  let best = evidenceOf(entries[0] as RadiusEntry);
  for (const entry of entries.slice(1)) {
    const e = evidenceOf(entry);
    if (e.tier === best.tier ? best.hub && !e.hub : e.tier === "potential") best = e;
  }
  return best;
}

/** Adds `own: true` when both change sets have the same non-empty owner; the key is left out otherwise. */
function withOwn(collision: Collision, a: ChangeSet, b: ChangeSet): Collision {
  const owner = ownerKey(a);
  if (owner !== "" && owner === ownerKey(b)) collision.own = true;
  return collision;
}

/** The radius entries that count as evidence for the land-first rule: the ones not reached only through a hub. */
function direct(cs: ChangeSet): RadiusEntry[] {
  return cs.radius.filter((entry) => !entry.via_hub);
}

/** Whether a changed node of `changed` is in `other`'s radius through an entry that is not via a hub. */
function reaches(changed: ChangeSet, other: ChangeSet): boolean {
  const ids = new Set(direct(other).map((entry) => entry.id));
  return changed.nodes.some((id) => ids.has(id));
}

type LandFirst = Pick<Collision, "land_first" | "land_first_reason">;

/**
 * Which of two colliding change sets should merge first, as advice a person can check: the answer is the same in
 * either argument order, and nothing reads it to reorder or block anything.
 *
 * 1. Upstream: a radius lists consumers, so a changed node of `x` that sits in `y`'s radius means `x` depends on `y`'s
 *    change and `y` is upstream. When that holds one way only, the upstream change lands first (`upstream`).
 * 2. Smaller radius: when it holds both ways or neither (a collision of tier `direct`, on a shared node, is "both" and
 *    never takes step 1), the change with fewer radius entries lands first (`smaller_radius`). The entries compared
 *    are the ones sent, capped at 200 per tier, not `reachable_total`.
 * 3. Older: on a tie, the earlier `created_at`; on a tie again, the smaller id (`older`).
 *
 * Radius entries reached only through a collapsed hub count in none of these steps. A collision of tier `reachable`
 * gets no advice (the link is too weak): both fields are absent. The result is `{}` then, never `undefined`.
 */
export function landFirst(a: ChangeSet, b: ChangeSet, tier: CollisionTier): LandFirst {
  if (tier === "reachable") return {};
  // A direct collision is a shared changed node, which counts as "both": step 1 is skipped for it, even when one
  // change also has another changed node in the other's radius.
  if (tier !== "direct") {
    const aInB = reaches(a, b);
    const bInA = reaches(b, a);
    if (aInB !== bInA) return { land_first: aInB ? b.id : a.id, land_first_reason: "upstream" };
  }

  const sizeA = direct(a).length;
  const sizeB = direct(b).length;
  if (sizeA !== sizeB)
    return { land_first: sizeA < sizeB ? a.id : b.id, land_first_reason: "smaller_radius" };

  const timeA = Date.parse(a.created_at);
  const timeB = Date.parse(b.created_at);
  const older = timeA !== timeB && !Number.isNaN(timeA) && !Number.isNaN(timeB) ? timeA < timeB : a.id < b.id;
  return { land_first: older ? a.id : b.id, land_first_reason: "older" };
}

/** Adds the land-first advice of the pair to a collision; the keys are left out when there is none. */
function withLandFirst(collision: Collision, a: ChangeSet, b: ChangeSet): Collision {
  return Object.assign(collision, landFirst(a, b, collision.tier));
}

function compare(
  first: ChangeSet,
  firstIndex: Index,
  second: ChangeSet,
  secondIndex: Index,
): Collision | null {
  if (skipped(first, second)) return null;
  const [a, b, ai, bi] =
    first.id < second.id
      ? [first, second, firstIndex, secondIndex]
      : [second, first, secondIndex, firstIndex];

  const shared = [...ai.nodes].filter((id) => bi.nodes.has(id));
  if (shared.length > 0) {
    shared.sort(byCode);
    return withLandFirst(
      withOwn(
        {
          a: a.id,
          b: b.id,
          tier: "direct",
          nodes: shared.slice(0, MAX_NODES),
          nodes_total: shared.length,
        },
        a,
        b,
      ),
      a,
      b,
    );
  }

  // Each changed node of one change set that sits in the other's radius, in both directions. No node is in both
  // lists: a node changed by both would have been a direct collision.
  const evidence = new Map<string, { tier: "potential" | "reachable"; hub: boolean }>();
  for (const [changed, other] of [
    [ai, bi],
    [bi, ai],
  ] as const) {
    for (const id of changed.nodes) {
      const entries = other.radius.get(id);
      if (entries !== undefined) evidence.set(id, bestEvidence(entries));
    }
  }
  if (evidence.size === 0) return null;

  const tier = [...evidence.values()].some((e) => e.tier === "potential") ? "potential" : "reachable";
  const atTier = [...evidence].filter(([, e]) => e.tier === tier);
  const nodes = atTier.map(([id]) => id).sort(byCode);
  const collision: Collision = {
    a: a.id,
    b: b.id,
    tier,
    nodes: nodes.slice(0, MAX_NODES),
    nodes_total: nodes.length,
  };
  if (atTier.every(([, e]) => e.hub)) collision.via_hub = true;
  return withLandFirst(withOwn(collision, a, b), a, b);
}

/**
 * The collision between two change sets, or `null` when there is none or the pair is skipped. A pair is skipped when
 * the change sets are in different repos or on different base branches, either one is `merged` or `proposed`, or they
 * share a non-empty `head_ref` (unless one is a session and the owners differ). `direct` means a changed node in
 * common; otherwise a changed node of one that is in the other's radius is `potential` (a `direct` or `potential`
 * entry) or `reachable`, and an entry through a hub counts one tier lower. `a` is the lower id of the two. A `direct` or `potential` collision also
 * carries `land_first` and `land_first_reason` (see `landFirst`); `reachable` does not. `own` is
 * `true` when both change sets have the same non-empty owner (a GitHub login, compared without case or edge spaces):
 * two of one person's open changes are reported like two people's.
 */
export function collide(a: ChangeSet, b: ChangeSet): Collision | null {
  return compare(a, indexOf(a), b, indexOf(b));
}

/**
 * Duplicate ids reduced to one copy, so the result never depends on input order: of the copies of an id, the one
 * whose `JSON.stringify` is lexically smallest is kept.
 */
function distinct(sets: ChangeSet[]): ChangeSet[] {
  const best = new Map<string, { cs: ChangeSet; json: string }>();
  for (const cs of sets) {
    const json = JSON.stringify(cs);
    const seen = best.get(cs.id);
    if (seen === undefined || json < seen.json) best.set(cs.id, { cs, json });
  }
  return [...best.values()].map((v) => v.cs);
}

/**
 * Every collision among `sets`, each pair once with its highest tier, sorted by tier (`direct`, `potential`,
 * `reachable`), then `a`, then `b`. A change set is never compared with itself, and change sets with the same id are
 * reduced to one copy first. With `opts.only` (a change set id), only the pairs that include that change set.
 */
export function collisions(input: ChangeSet[], opts: { only?: string } = {}): Collision[] {
  const sets = distinct(input);
  const indexes = new Map<ChangeSet, Index>();
  const get = (cs: ChangeSet): Index => {
    let i = indexes.get(cs);
    if (i === undefined) {
      i = indexOf(cs);
      indexes.set(cs, i);
    }
    return i;
  };
  const found: Collision[] = [];
  for (let i = 0; i < sets.length; i++) {
    const first = sets[i] as ChangeSet;
    for (let j = i + 1; j < sets.length; j++) {
      const second = sets[j] as ChangeSet;
      if (opts.only !== undefined && first.id !== opts.only && second.id !== opts.only) continue;
      const c = compare(first, get(first), second, get(second));
      if (c !== null) found.push(c);
    }
  }
  return found.sort(
    (x, y) => TIER_ORDER[x.tier] - TIER_ORDER[y.tier] || byCode(x.a, y.a) || byCode(x.b, y.b),
  );
}
