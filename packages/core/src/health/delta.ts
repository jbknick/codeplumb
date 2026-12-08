import { LIMITS } from "@codeplumb/protocol";
import type { ReviewDiff } from "../review/diff.js";
import type { Impact } from "../review/impact.js";
import type { HealthDelta } from "./types.js";

/** What `healthDelta` reads. Nothing here is computed at the pull request's base commit: only the head is indexed. */
export interface HealthDeltaInput {
  diff: ReviewDiff;
  impact: Impact;
  /**
   * The ids of every member of an exact or near duplicate group in the head index: function-like symbols outside
   * excluded paths (the groups `codeplumb health` counts).
   */
  dupsHead: ReadonlySet<string>;
  /** The `exact_hash` of every function-like symbol of the head index's main layer outside excluded paths. */
  headExactHashes: ReadonlySet<string>;
  /** The id of the one group a repo-relative path belongs to, or null (`groupOfFile`). */
  groupOfFile: (path: string) => string | null;
}

/**
 * The health numbers of one pull request, from its diff and its blast radius. Pure: no store, no clock, the same
 * input gives the same bytes.
 *
 * - `dup_added`: changes of kind `added` or `modified` whose symbol after the change is a member of a duplicate group
 *   at the head (the duplicate members the pull request adds or edits).
 * - `dup_removed`: changes of kind `removed` or `modified` whose code before the change still exists elsewhere at the
 *   head (an exact copy), and which no longer have that code: removed, or rewritten to a different hash. Near copies
 *   are not counted.
 * - `crossings_added`: the number of boundary crossings in the blast radius (what `codeplumb review` prints as
 *   `Crossings:`), not only the ones the pull request created.
 * - `radius_direct`, `radius_potential`: the distinct ids at hop 1, and at hops 2 and 3, of `impact.callersByHop`.
 *   `radius_reachable`: `impact.reachable.total`. These are counted over the whole review and are not cut by the
 *   wire listing of the radius, so they can exceed the number of `r` records of the same upload.
 * - `areas`: the distinct non-null groups of the head-side path of every changed symbol and changed file (the base-side
 *   path of a removed one), sorted, at most 500.
 */
export function healthDelta(input: HealthDeltaInput): HealthDelta {
  const { diff, impact, dupsHead, headExactHashes, groupOfFile } = input;
  let dupAdded = 0;
  let dupRemoved = 0;
  for (const c of diff.changes) {
    if ((c.kind === "added" || c.kind === "modified") && c.after !== undefined && dupsHead.has(c.after.id)) {
      dupAdded += 1;
    }
    if (
      (c.kind === "removed" || c.kind === "modified") &&
      c.before !== undefined &&
      headExactHashes.has(c.before.exactHash) &&
      (c.after === undefined || c.after.exactHash !== c.before.exactHash)
    ) {
      dupRemoved += 1;
    }
  }
  const idsAt = (hops: readonly number[]): number => {
    const ids = new Set<string>();
    for (const h of impact.callersByHop) if (hops.includes(h.hop)) for (const id of h.ids) ids.add(id);
    return ids.size;
  };
  const paths = [...diff.changes.map((c) => (c.after ?? c.before)?.path), ...diff.files.map((f) => f.path)];
  const areas = new Set<string>();
  for (const path of paths) {
    if (path === undefined) continue;
    const group = groupOfFile(path);
    if (group !== null) areas.add(group);
  }
  return {
    dup_added: dupAdded,
    dup_removed: dupRemoved,
    crossings_added: impact.crossings.length,
    radius_direct: idsAt([1]),
    radius_potential: idsAt([2, 3]),
    radius_reachable: impact.reachable.total,
    areas: [...areas].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).slice(0, LIMITS.health_areas),
  };
}
