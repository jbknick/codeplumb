import { catchKey } from "../catchlog/log.js";
import { components, type ImportAdjacency, neighborhood } from "../rules/cycles.js";

/**
 * The strongly connected components of 2 or more files, reachable from `seeds` within the caps, that hold a seed.
 * Each component is its file ids sorted; the list is sorted by the first id. Defaults are `newCyclePaths`'s.
 */
export function cycleComponents(
  adj: ImportAdjacency,
  seeds: readonly string[],
  opts: { maxDepth?: number; maxFiles?: number } = {},
): string[][] {
  const graph = neighborhood(adj, seeds, opts.maxDepth ?? 50, opts.maxFiles ?? 5000);
  const seedSet = new Set(seeds);
  return components(graph)
    .filter((c) => c.length >= 2 && c.some((f) => seedSet.has(f)))
    .map((c) => [...c].sort())
    .sort((a, b) => ((a[0] as string) < (b[0] as string) ? -1 : (a[0] as string) > (b[0] as string) ? 1 : 0));
}

/**
 * The catch-log key of a cycle (the key the Stop hook logs): the whole component, repo-relative paths. A pull request
 * that adds a file to an existing cycle makes a new key.
 */
export function cycleKey(paths: readonly string[]): string {
  const sorted = [...paths].sort();
  return catchKey("cycle", sorted[0] ?? "", sorted.join("|"));
}
