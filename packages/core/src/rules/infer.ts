import { repoOfId } from "../ids.js";
import { DEFAULT_GROUP_GLOBS } from "../overlay/defaults.js";
import type { Store } from "../store/index.js";
import { dirGlobMatcher } from "../workspace/globs.js";
import { loadRules, writeRules } from "./load.js";
import { normalizeRules, RULES_MIN_CONFIDENCE, type RuleGroup, type Rules } from "./schema.js";

/** An import edge pair counts as a probable violation at or below this many edges and below the share next to it. */
const VIOLATION_MAX_EDGES = 2;
const VIOLATION_MAX_SHARE = 0.05;
const CYCLE_FACTOR = 0.8;
const PUBLIC_SHARE = 0.5;
const PUBLIC_MAX = 5;
/** Schema limits (`schema.ts`): groups per file, `mayUse` / `violations` entries per group, path and glob length. */
const MAX_GROUPS = 200;
const MAX_LIST = 50;
const MAX_GLOB = 300;
const SKIP_TOP_DIRS = new Set(["node_modules", "vendor"]);

interface Candidate {
  id: string;
  name: string;
  dir: string;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const round3 = (n: number): number => Math.round(n * 1000) / 1000;

/** Escapes glob metacharacters so a directory name such as `[slug]` matches itself (picomatch backslash escapes). */
export function escapeGlob(dir: string): string {
  return dir.replace(/[\\[\]{}()*?!+@]/g, "\\$&");
}

/** Strips leading and trailing `-` in linear time (a `-+$` regex backtracks quadratically on long runs). */
function trimDashes(s: string): string {
  let a = 0;
  let b = s.length;
  while (a < b && s.charCodeAt(a) === 45) a++;
  while (b > a && s.charCodeAt(b - 1) === 45) b--;
  return s.slice(a, b);
}

export function groupSlug(dir: string): string {
  const s = trimDashes(trimDashes(dir.toLowerCase().replace(/[^a-z0-9]+/g, "-")).slice(0, 62));
  return s || "group";
}

/** Gives each directory a unique group id (`-2`, `-3` on a clash), in directory order. */
function candidates(dirs: { dir: string; name?: string }[]): Candidate[] {
  const used = new Set<string>();
  return [...dirs]
    .sort((a, b) => cmp(a.dir, b.dir))
    .map((d) => {
      const base = groupSlug(d.dir);
      let id = base;
      for (let n = 2; used.has(id); n++) id = `${base.slice(0, 60)}-${n}`;
      used.add(id);
      return { id, name: (d.name ?? d.dir).slice(0, 80) || id, dir: d.dir };
    });
}

function ancestors(path: string): string[] {
  const segs = path.split("/").slice(0, -1);
  const out: string[] = [];
  for (let i = segs.length; i >= 1; i--) out.push(segs.slice(0, i).join("/"));
  return out;
}

/** Workspace packages, else the default group globs, else top-level source directories; at least 2 or none. */
function pickCandidates(workspaces: { name: string; dir: string }[], paths: readonly string[]): Candidate[] {
  const hasFiles = (dir: string) => paths.some((p) => p.startsWith(`${dir}/`));
  const ws = workspaces.filter((w) => w.dir !== "." && w.dir !== "" && hasFiles(w.dir));
  const byWs = candidates(ws);
  if (byWs.length >= 2) return byWs;

  const match = dirGlobMatcher(DEFAULT_GROUP_GLOBS);
  const defaults = new Set<string>();
  for (const p of paths) for (const d of ancestors(p)) if (match(d)) defaults.add(d);
  const byDefault = candidates([...defaults].map((dir) => ({ dir })));
  if (byDefault.length >= 2) return byDefault;

  const top = new Set<string>();
  for (const p of paths) {
    const segs = p.split("/");
    const first = segs[0] as string;
    if (segs.length >= 2 && !first.startsWith(".") && !SKIP_TOP_DIRS.has(first)) top.add(first);
  }
  if (top.size >= 2) return candidates([...top].map((dir) => ({ dir })));
  // A single `src/` style root: its subdirectories are the groups.
  const only = [...top][0];
  if (only !== undefined) {
    const subs = new Set<string>();
    for (const p of paths) {
      const segs = p.split("/");
      if (segs[0] === only && segs.length >= 3) subs.add(`${only}/${segs[1]}`);
    }
    if (subs.size >= 2) return candidates([...subs].map((dir) => ({ dir })));
  }
  return [];
}

/**
 * Infers boundary rules from the main layer's file `imports` edges (spec section 14, "Inferring rules"). One query
 * reads the edges; the rest is counting. Pure and deterministic: the groups are sorted by id, so the same index gives
 * the same list. Returns `[]` when fewer than 2 candidate groups exist.
 */
export function inferRules(store: Store): RuleGroup[] {
  let repo: string | undefined;
  try {
    repo = store.repo();
  } catch {
    repo = store.listRepos()[0]?.name;
  }
  if (repo === undefined) return [];
  const paths = (
    store.db
      .prepare("SELECT path FROM files WHERE layer = 'main' AND deleted = 0 AND repo = ? ORDER BY path")
      .all(repo) as { path: string }[]
  ).map((r) => r.path);
  const workspaces = store
    .listWorkspaces()
    .filter((w) => repoOfId(w.id) === repo || w.id.startsWith(`ws:${repo}:`))
    .map((w) => ({ name: w.name, dir: w.dir }));
  const cands = pickCandidates(workspaces, paths);
  if (cands.length < 2) return [];

  const byDir = new Map(cands.map((c, i) => [c.dir, i]));
  const groupOf = (path: string): number => {
    for (const d of ancestors(path)) {
      const i = byDir.get(d);
      if (i !== undefined) return i;
    }
    return -1;
  };

  const rows = store.db
    .prepare(
      `SELECT sf.path AS src, df.path AS dst
       FROM edges e
       JOIN files sf ON sf.id = e.src AND sf.layer = 'main' AND sf.deleted = 0 AND sf.repo = @repo
       JOIN files df ON df.id = e.dst AND df.layer = 'main' AND df.deleted = 0 AND df.repo = @repo
       WHERE e.kind = 'imports' AND e.layer = 'main'`,
    )
    .all({ repo }) as { src: string; dst: string }[];

  const n = cands.length;
  const cross: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  const incomingByFile: Map<string, number>[] = Array.from({ length: n }, () => new Map());
  for (const r of rows) {
    const a = groupOf(r.src);
    const b = groupOf(r.dst);
    if (a < 0 || b < 0 || a === b) continue;
    (cross[a] as number[])[b] = ((cross[a] as number[])[b] as number) + 1;
    const m = incomingByFile[b] as Map<string, number>;
    m.set(r.dst, (m.get(r.dst) ?? 0) + 1);
  }

  const mayUse: string[][] = [];
  const violations: { to: string; edges: number }[][] = [];
  const confidence: number[] = [];
  for (let a = 0; a < n; a++) {
    const row = cross[a] as number[];
    const total = row.reduce((s, x) => s + x, 0);
    const uses: string[] = [];
    const bad: { to: string; edges: number }[] = [];
    let minority = 0;
    for (let b = 0; b < n; b++) {
      const e = row[b] as number;
      if (e === 0) continue;
      const id = (cands[b] as Candidate).id;
      if (e <= VIOLATION_MAX_EDGES && e < VIOLATION_MAX_SHARE * total) {
        bad.push({ to: id, edges: e });
        minority += e;
      } else uses.push(id);
    }
    mayUse.push(uses.sort(cmp));
    violations.push(bad.sort((x, y) => cmp(x.to, y.to)));
    const hasIncoming = (incomingByFile[a]?.size ?? 0) > 0;
    confidence.push(total === 0 ? (hasIncoming ? 1 : 0) : 1 - minority / total);
  }
  // A cycle between two groups that both use each other leaves both allowed, with less confidence.
  const idIndex = new Map(cands.map((c, i) => [c.id, i]));
  const inCycle = new Set<number>();
  for (let a = 0; a < n; a++) {
    for (const id of mayUse[a] as string[]) {
      const b = idIndex.get(id) as number;
      if ((mayUse[b] as string[]).includes((cands[a] as Candidate).id)) {
        inCycle.add(a);
        inCycle.add(b);
      }
    }
  }
  for (const a of inCycle) confidence[a] = (confidence[a] as number) * CYCLE_FACTOR;

  // Trim to the schema limits: drop groups whose glob is too long, keep the 200 busiest (files plus edges).
  const fileCount = new Array<number>(n).fill(0);
  for (const p of paths) {
    const g = groupOf(p);
    if (g >= 0) fileCount[g] = (fileCount[g] as number) + 1;
  }
  const weight = (i: number): number => {
    let w = fileCount[i] as number;
    for (let j = 0; j < n; j++)
      w += ((cross[i] as number[])[j] as number) + ((cross[j] as number[])[i] as number);
    return w;
  };
  const kept = cands
    .map((c, i) => ({ c, i }))
    .filter(({ c }) => `${escapeGlob(c.dir)}/**`.length <= MAX_GLOB)
    .sort((x, y) => weight(y.i) - weight(x.i) || cmp(x.c.id, y.c.id))
    .slice(0, MAX_GROUPS);
  const keptIds = new Set(kept.map((k) => k.c.id));
  const topByEdges = <T>(items: T[], edges: (t: T) => number, id: (t: T) => string): T[] =>
    items
      .filter((t) => keptIds.has(id(t)))
      .sort((x, y) => edges(y) - edges(x) || cmp(id(x), id(y)))
      .slice(0, MAX_LIST)
      .sort((x, y) => cmp(id(x), id(y)));

  const groups = kept.map(({ c, i }): RuleGroup => {
    const incoming = incomingByFile[i] as Map<string, number>;
    const sum = [...incoming.values()].reduce((s, x) => s + x, 0);
    const files = [...incoming.entries()].sort((x, y) => y[1] - x[1] || cmp(x[0], y[0]));
    const pub: string[] = [];
    let acc = 0;
    for (const [file, count] of files) {
      if (pub.length >= PUBLIC_MAX || acc >= PUBLIC_SHARE * sum) break;
      if (file.length <= MAX_GLOB) pub.push(file);
      acc += count;
    }
    const row = cross[i] as number[];
    const edgesTo = (id: string): number => row[idIndex.get(id) as number] as number;
    const uses = topByEdges(mayUse[i] as string[], edgesTo, (x) => x);
    const v = topByEdges(
      violations[i] as { to: string; edges: number }[],
      (x) => x.edges,
      (x) => x.to,
    );
    return {
      id: c.id,
      name: c.name,
      selectors: [{ type: "glob", glob: `${escapeGlob(c.dir)}/**` }],
      mayUse: uses,
      ...(pub.length > 0 ? { public: pub.sort(cmp) } : {}),
      source: "inferred",
      confidence: round3(confidence[i] as number),
      approved: false,
      ...(v.length > 0 ? { violations: v } : {}),
    };
  });
  return groups.sort((x, y) => cmp(x.id, y.id));
}

/** Keeps approved and manual groups as they are; the inferred groups replace every other group. Sorted by id. */
export function mergeInferred(existing: Rules, inferred: readonly RuleGroup[]): Rules {
  const kept = existing.groups.filter((g) => g.approved || g.source === "manual");
  const taken = new Set(kept.map((g) => g.id));
  // An imported group already covers its directory: do not infer a second group over the same globs.
  const covered = new Set(
    kept.flatMap((g) => g.selectors.flatMap((s) => (s.type === "glob" ? [s.glob] : []))),
  );
  const fresh = inferred.filter(
    (g) => !taken.has(g.id) && !g.selectors.some((s) => s.type === "glob" && covered.has(s.glob)),
  );
  const groups = [...kept, ...fresh].sort((a, b) => cmp(a.id, b.id));
  return { ...existing, groups };
}

export interface InferOutcome {
  /** Inferred groups written (kept groups are not counted). */
  inferred: number;
  /** Of those, the ones at or above `RULES_MIN_CONFIDENCE`. */
  high: number;
  written: boolean;
  /** The first problem of an existing rules file that is invalid; nothing was inferred or written. */
  invalid?: string;
}

/**
 * Infers rules from the index and writes `.codeplumb/rules.json`, keeping approved and manual groups. Writes nothing
 * with fewer than 2 candidate groups or when the existing file is invalid (it is never overwritten).
 */
export function inferAndWriteRules(store: Store, root: string): InferOutcome {
  const none: InferOutcome = { inferred: 0, high: 0, written: false };
  const loaded = loadRules(root);
  if (loaded.errors.length > 0) return { ...none, invalid: loaded.errors[0] ?? "invalid" };
  const inferred = inferRules(store);
  if (inferred.length === 0) return none;
  const merged = mergeInferred(loaded.rules, inferred);
  const mine = merged.groups.filter((g) => g.source === "inferred" && !g.approved);
  // Leave a hand-formatted file alone when nothing changed (both sides go through the schema first).
  const same = JSON.stringify(normalizeRules(merged)) === JSON.stringify(normalizeRules(loaded.rules));
  if (!same) writeRules(root, merged);
  return {
    inferred: mine.length,
    high: mine.filter((g) => (g.confidence ?? 0) >= RULES_MIN_CONFIDENCE).length,
    written: !same,
  };
}
