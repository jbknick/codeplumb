import { isExcludedPath, kindFamily } from "../dup/filters.js";
import { effectiveGroups } from "../overlay/repo.js";
import type { ReviewDiff } from "../review/diff.js";
import type { Impact } from "../review/impact.js";
import type { Store } from "../store/index.js";
import { duplicateGroups, knownFunctionIds } from "./compute.js";
import { type HealthDeltaInput, healthDelta } from "./delta.js";
import { groupOfFileOrdered, matchOrder } from "./group-of-file.js";
import type { HealthDelta } from "./types.js";

/**
 * What the head index says about duplicates, for `healthDelta`: the ids of every member of an exact or near group
 * (`dupsHead`) and the exact hashes of the function-like symbols of the main layer (`headExactHashes`), both outside
 * excluded paths. Reads the store and writes nothing.
 */
export function headDuplicates(store: Store): Pick<HealthDeltaInput, "dupsHead" | "headExactHashes"> {
  const dupsHead = new Set<string>();
  for (const members of duplicateGroups(store, knownFunctionIds(store))) {
    for (const id of members) dupsHead.add(id);
  }
  const files = new Map(store.mainFiles().map((f) => [f.id, f]));
  const headExactHashes = new Set<string>();
  for (const s of store.mainSymbols()) {
    if (kindFamily(s.kind) === null) continue;
    const f = files.get(s.fileId);
    if (f && !isExcludedPath(f.path)) headExactHashes.add(s.exactHash);
  }
  return { dupsHead, headExactHashes };
}

/** `groupOfFile` for the groups the index reads (user groups, then the default directories), by repo-relative path. */
export function groupResolver(store: Store): (path: string) => string | null {
  const ordered = matchOrder(effectiveGroups(store));
  const byPath = new Map(store.effectiveFiles().map((f) => [f.path, f]));
  return (path) => {
    const file = byPath.get(path);
    return groupOfFileOrdered(ordered, path, {
      ...(file === undefined ? {} : { id: file.id }),
      ...(file?.workspaceId == null ? {} : { workspace: file.workspaceId }),
    });
  };
}

/** `healthDelta` with the duplicate sets and the group lookup read from the head index in `store`. */
export function healthDeltaOfStore(store: Store, diff: ReviewDiff, impact: Impact): HealthDelta {
  return healthDelta({ diff, impact, ...headDuplicates(store), groupOfFile: groupResolver(store) });
}
