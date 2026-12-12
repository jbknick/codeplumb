import { isFileId, pathOfFileId } from "../ids.js";
import type { Store } from "../store/index.js";

/** Outgoing file-level `imports` neighbors of each given file id. A file with none may be absent from the map. */
export type ImportAdjacency = (ids: readonly string[]) => Map<string, string[]>;

export interface CycleOptions {
  /** BFS depth from the batch files. Default 50. */
  maxDepth?: number;
  /** Files loaded around the batch. Default 5,000. */
  maxFiles?: number;
  /** Cycles reported. Default 3. */
  maxCycles?: number;
}

/** A new file-level import cycle: `files` are repo file ids (the shortest cycle through a batch file, not closed). */
export interface NewCycle {
  files: string[];
}

const DEFAULTS = { maxDepth: 50, maxFiles: 5000, maxCycles: 3 };

/** Loads the forward neighborhood of `seeds` (BFS, depth and size capped) as an adjacency map. */
export function neighborhood(
  adj: ImportAdjacency,
  seeds: readonly string[],
  maxDepth: number,
  maxFiles: number,
): Map<string, string[]> {
  const graph = new Map<string, string[]>();
  let frontier = [...new Set(seeds)].slice(0, maxFiles);
  const seen = new Set(frontier);
  for (let depth = 0; frontier.length > 0 && depth <= maxDepth; depth++) {
    const out = adj(frontier);
    const next: string[] = [];
    for (const id of frontier) {
      const dsts = out.get(id) ?? [];
      graph.set(id, dsts);
      if (depth === maxDepth) continue;
      for (const d of dsts) {
        if (seen.has(d) || seen.size >= maxFiles) continue;
        seen.add(d);
        next.push(d);
      }
    }
    frontier = next;
  }
  return graph;
}

/** Strongly connected components of `graph` (edges to nodes outside it are ignored), iterative Tarjan. */
export function components(graph: Map<string, string[]>): string[][] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const result: string[][] = [];
  let counter = 0;
  for (const root of graph.keys()) {
    if (index.has(root)) continue;
    const work: { v: string; i: number }[] = [{ v: root, i: 0 }];
    index.set(root, counter);
    low.set(root, counter++);
    stack.push(root);
    onStack.add(root);
    while (work.length > 0) {
      const top = work[work.length - 1] as { v: string; i: number };
      const edges = graph.get(top.v) ?? [];
      if (top.i < edges.length) {
        const w = edges[top.i++] as string;
        if (!graph.has(w)) continue;
        if (!index.has(w)) {
          index.set(w, counter);
          low.set(w, counter++);
          stack.push(w);
          onStack.add(w);
          work.push({ v: w, i: 0 });
        } else if (onStack.has(w)) {
          low.set(top.v, Math.min(low.get(top.v) as number, index.get(w) as number));
        }
        continue;
      }
      work.pop();
      const parent = work[work.length - 1];
      if (parent) low.set(parent.v, Math.min(low.get(parent.v) as number, low.get(top.v) as number));
      if (low.get(top.v) === index.get(top.v)) {
        const comp: string[] = [];
        let w: string;
        do {
          w = stack.pop() as string;
          onStack.delete(w);
          comp.push(w);
        } while (w !== top.v);
        result.push(comp);
      }
    }
  }
  return result;
}

/** Shortest cycle through `start` that stays inside `members` (BFS back to `start`); not closed. */
function shortestCycle(graph: Map<string, string[]>, members: Set<string>, start: string): string[] {
  const prev = new Map<string, string>();
  let frontier = [start];
  const seen = new Set([start]);
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const v of frontier) {
      for (const w of graph.get(v) ?? []) {
        if (!members.has(w)) continue;
        if (w === start) {
          const path = [v];
          while (path[0] !== start) path.unshift(prev.get(path[0] as string) as string);
          return path;
        }
        if (seen.has(w)) continue;
        seen.add(w);
        prev.set(w, v);
        next.push(w);
      }
    }
    frontier = next;
  }
  return [start];
}

/**
 * New file-level import cycles (spec section 14): a strongly connected component of size 2 or more of the working
 * view's `imports` graph that holds a batch file and whose files are not all inside one component of the main graph.
 * Only the forward neighborhood of the batch files is loaded. One cycle per component (the shortest through a batch
 * file), ordered by the batch order, at most `maxCycles`.
 */
export function newCycles(
  working: ImportAdjacency,
  main: ImportAdjacency,
  batch: readonly string[],
  opts: CycleOptions = {},
): NewCycle[] {
  const o = { ...DEFAULTS, ...opts };
  const graph = neighborhood(working, batch, o.maxDepth, o.maxFiles);
  const comps = new Map<string, string[]>();
  for (const c of components(graph)) {
    if (c.length < 2) continue;
    for (const f of c) comps.set(f, c);
  }
  const out: NewCycle[] = [];
  const done = new Set<string[]>();
  for (const b of batch) {
    const comp = comps.get(b);
    if (comp === undefined || done.has(comp)) continue;
    done.add(comp);
    if (inMainComponent(main, comp, o)) continue;
    out.push({ files: shortestCycle(graph, new Set(comp), b) });
    if (out.length >= o.maxCycles) break;
  }
  return out;
}

/** True when every file of `files` lies in the same strongly connected component of the main graph. */
function inMainComponent(main: ImportAdjacency, files: string[], o: typeof DEFAULTS): boolean {
  const graph = neighborhood(main, files, o.maxDepth, o.maxFiles);
  const first = files[0] as string;
  const comp = components(graph).find((c) => c.includes(first));
  if (comp === undefined || comp.length < 2) return false;
  const set = new Set(comp);
  return files.every((f) => set.has(f));
}

const EFF_FILES = `eff_files AS (
  SELECT id, layer, deleted FROM files WHERE layer = 'working'
  UNION ALL
  SELECT m.id, m.layer, m.deleted FROM files m WHERE m.layer = 'main'
    AND NOT EXISTS (SELECT 1 FROM files w WHERE w.id = m.id AND w.layer = 'working')
)`;

function adjacencyOf(store: Store, sql: string): ImportAdjacency {
  const stmt = store.db.prepare(sql);
  return (ids) => {
    const out = new Map<string, string[]>();
    if (ids.length === 0) return out;
    for (const r of stmt.all(JSON.stringify(ids)) as { src: string; dst: string }[]) {
      if (!isFileId(r.dst)) continue;
      const list = out.get(r.src);
      if (list) list.push(r.dst);
      else out.set(r.src, [r.dst]);
    }
    return out;
  };
}

/** `imports` adjacency of the effective (working over main) view of a store. */
export function effectiveImports(store: Store): ImportAdjacency {
  return adjacencyOf(
    store,
    `WITH ${EFF_FILES}
     SELECT e.src, e.dst FROM edges e JOIN eff_files f ON f.id = e.file_id AND f.layer = e.layer
     WHERE f.deleted = 0 AND e.kind = 'imports' AND e.src IN (SELECT value FROM json_each(?))
     ORDER BY e.src, e.dst`,
  );
}

/** `imports` adjacency of the main layer only. */
export function mainImports(store: Store): ImportAdjacency {
  return adjacencyOf(
    store,
    `SELECT e.src, e.dst FROM edges e JOIN files f ON f.id = e.file_id AND f.layer = e.layer
     WHERE e.layer = 'main' AND f.deleted = 0 AND e.kind = 'imports' AND e.src IN (SELECT value FROM json_each(?))
     ORDER BY e.src, e.dst`,
  );
}

/** New import cycles of the batch (repo-relative paths), as repo-relative file paths. Fails open: no findings. */
export function newCyclePaths(
  store: Store,
  batchFileIds: readonly string[],
  opts?: CycleOptions,
): string[][] {
  try {
    return newCycles(effectiveImports(store), mainImports(store), batchFileIds, opts).map((c) =>
      c.files.map(pathOfFileId),
    );
  } catch {
    return [];
  }
}
