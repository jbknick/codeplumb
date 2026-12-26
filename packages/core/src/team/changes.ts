import { isAbsolute, relative } from "node:path";
import { type ChangeSet, type Collision, type CollisionTier, MAX_STRING_LENGTH } from "@codeplumb/protocol";
import { fileId, fileIdOfSymId, kindOfId, pathOfFileId } from "../ids.js";
import { nodeInfo } from "../search/node.js";
import { type Store, safeRepo } from "../store/index.js";
import { currentBaseBranch, currentBranch } from "./branches.js";
import { cacheAgeSeconds, readChangeSetsFull, readTeamFeatures, type TeamCache } from "./cache.js";
import { collisions } from "./collisions.js";
import type { CrossRepoFinding } from "./crossRepo.js";
import { untrustedText } from "./untrusted.js";
import { deepCollisionsOn, visibleCollisions } from "./visible.js";

// Which open change sets touch a node, a file or a pull request's change set, and which of them collide. Pure over
// plain data and a lookup into the local index: the team cache is read by the caller, and nothing here reaches a
// network. Warn only; nothing here blocks anything.

/** How a change set touches the target: it changes the node, changes code in the same file, or has it in its radius. */
export type Touches = "node" | "file" | "radius";

/** The most symbols of one file a path target looks at. */
export const MAX_FILE_SYMBOLS = 200;

export interface ChangeEntry {
  id: string;
  source: ChangeSet["source"];
  state: ChangeSet["state"];
  owner: string;
  /** The change set's head branch (`head_ref`), not its `#<n>` reference. */
  ref: string;
  touches: Touches;
  /** The radius entry's tier, or the collision's tier for a `pr:` or own-branch answer. */
  tier?: CollisionTier;
}

export interface ChangesAnswer {
  target: string | null;
  changes: ChangeEntry[];
  collisions: Collision[];
  changes_total: number;
  collisions_total: number;
  /**
   * Other repositories of the team that call or serve what this branch's change set serves or calls (`crossRepo.ts`).
   * `changesFor` and the cache never fill it: the caller does, with one lookup, and a failed lookup leaves it empty.
   */
  cross_repo: CrossRepoFinding[];
}

/** What `changesFor` answers when it cannot: no open change set for a `pr:` target, or a target that is no node. */
export interface ChangesError {
  error: "no_open_change" | "not_found";
  target: string;
}

export type ChangesResult = ChangesAnswer | ChangesError;

/** What the local index knows about a target: the node, its file path and, for a file, the symbols in it. */
export interface ResolvedTarget {
  id: string;
  path: string;
  symbols: string[];
}

export interface ChangesInput {
  /** A node id, `path:line`, a repo-relative path or `pr:<number>`; omitted means the current branch's change set. */
  target?: string;
  sets: ChangeSet[];
  /** The checked-out branch, or `null` (detached). Change sets with this `head_ref` are the caller's own. */
  ownRef: string | null;
  /** The current branch's base; `null` means no filter by base branch. */
  baseBranch: string | null;
  resolve: (target: string) => ResolvedTarget | null;
  /** The server's feature list (`readTeamFeatures`); `undefined` when it named none. */
  features?: ReadonlySet<string> | undefined;
}

export type TargetKind = "own" | "pr" | "node" | "path_line" | "path";

/** What kind of target a string is. Only `node`, `path_line` and `path` need the local index. */
export function targetKind(target: string | undefined): TargetKind {
  if (target === undefined || target.trim() === "") return "own";
  const t = target.trim();
  if (t.startsWith("pr:")) return "pr";
  if (kindOfId(t) !== undefined) return "node";
  return /^.+:\d+$/.test(t) ? "path_line" : "path";
}

const OPEN = new Set<ChangeSet["state"]>(["in_review", "in_progress"]);
const TIER_RANK: Record<CollisionTier, number> = { direct: 0, potential: 1, reachable: 2 };
const TOUCH_RANK: Record<Touches, number> = { node: 0, file: 1, radius: 2 };
const byCode = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const order = (entries: ChangeEntry[]): ChangeEntry[] =>
  entries.sort((a, b) => TOUCH_RANK[a.touches] - TOUCH_RANK[b.touches] || byCode(a.id, b.id));

function entryOf(cs: ChangeSet, touches: Touches, tier?: CollisionTier): ChangeEntry {
  return {
    id: cs.id,
    source: cs.source,
    state: cs.state,
    owner: cs.owner,
    ref: cs.head_ref,
    touches,
    ...(tier === undefined ? {} : { tier }),
  };
}

/** The strongest tier among the radius entries of `cs` whose id is in `ids`; `undefined` when none is. */
function radiusTier(cs: ChangeSet, ids: Set<string>): CollisionTier | undefined {
  let best: CollisionTier | undefined;
  for (const r of cs.radius)
    if (ids.has(r.id) && (best === undefined || TIER_RANK[r.tier] < TIER_RANK[best])) best = r.tier;
  return best;
}

/** The open change sets (`in_review`, `in_progress`) on `baseBranch` (any base when `null`), minus the own branch's. */
function listable(
  sets: ChangeSet[],
  baseBranch: string | null,
  ownRef: string | null | undefined,
): ChangeSet[] {
  return sets.filter(
    (cs) =>
      OPEN.has(cs.state) &&
      (baseBranch === null || cs.base_branch === baseBranch) &&
      (ownRef === undefined || ownRef === null || cs.head_ref !== ownRef),
  );
}

/**
 * The answer for the entries found: with deep collisions off, without the `radius` entries, and with only the
 * collisions `visibleCollisions` keeps among the listed change sets (and `own`, when given). Totals count what is left.
 */
function answerOf(
  target: string | null,
  entries: ChangeEntry[],
  pool: ChangeSet[],
  features: ReadonlySet<string> | undefined,
  own?: ChangeSet,
): ChangesAnswer {
  const shown = deepCollisionsOn(features) ? entries : entries.filter((e) => e.touches !== "radius");
  const listed = new Set(shown.map((e) => e.id));
  const sets = pool.filter((cs) => listed.has(cs.id));
  const found = visibleCollisions(collisions(own === undefined ? sets : [own, ...sets]), features);
  return {
    target,
    changes: order(shown),
    collisions: found,
    changes_total: shown.length,
    collisions_total: found.length,
    cross_repo: [],
  };
}

/** The other change sets that collide with `own`, each with the collision's tier, and the collisions among them. */
function around(
  own: ChangeSet,
  pool: ChangeSet[],
  target: string | null,
  features: ReadonlySet<string> | undefined,
): ChangesAnswer {
  const others = pool.filter((cs) => cs.id !== own.id);
  const byId = new Map(others.map((cs) => [cs.id, cs]));
  const entries: ChangeEntry[] = [];
  for (const c of collisions([own, ...others], { only: own.id })) {
    const other = byId.get(c.a === own.id ? c.b : c.a);
    if (other !== undefined) entries.push(entryOf(other, c.tier === "direct" ? "node" : "radius", c.tier));
  }
  return answerOf(target, entries, others, features, own);
}

/** The open change set of the checked-out branch: its pull request, else its branch, else its session. */
export function ownChangeSet(sets: ChangeSet[], ownRef: string | null): ChangeSet | undefined {
  if (ownRef === null) return undefined;
  const mine = sets.filter((cs) => cs.head_ref === ownRef && OPEN.has(cs.state));
  const rank = (cs: ChangeSet): number => (cs.source === "pr" ? 0 : cs.source === "branch" ? 1 : 2);
  return mine.sort((a, b) => rank(a) - rank(b) || byCode(a.id, b.id))[0];
}

/**
 * Which open change sets touch `target`, and which of them collide.
 *
 * Only change sets in state `in_review` or `in_progress` are listed, only those on `baseBranch` (all when it is
 * `null`), and never the caller's own (`head_ref` equal to `ownRef`). A `pr:<number>` target answers for that
 * `in_review` change set wherever the caller is checked out, on that pull request's base, and does not drop the
 * caller's own branch. With no target the answer is the one for the change set of the current branch, or empty
 * when the branch has none. A path target gives `node` and `radius`; a node id or `path:line` target gives `node`,
 * `file` and `radius`; a `pr:` or own-branch answer gives `node` for a `direct` collision and `radius` otherwise.
 * `ChangesError` when a `pr:` target has no open change set or another target is no node.
 */
export function changesFor(input: ChangesInput): ChangesResult {
  const { sets, ownRef, baseBranch } = input;
  const kind = targetKind(input.target);
  const typed = input.target?.trim() ?? "";

  if (kind === "pr") {
    const n = /^pr:(\d+)$/.exec(typed);
    const own =
      n === null ? undefined : sets.find((cs) => cs.pr === Number(n[1]) && cs.state === "in_review");
    if (own === undefined) return { error: "no_open_change", target: typed };
    return around(own, listable(sets, own.base_branch, undefined), typed, input.features);
  }

  if (kind === "own") {
    const own = ownChangeSet(sets, ownRef);
    if (own === undefined)
      return {
        target: null,
        changes: [],
        collisions: [],
        changes_total: 0,
        collisions_total: 0,
        cross_repo: [],
      };
    // The same pool as for `pr:<n>`: the collision engine skips the owner's own change sets on this head (pull
    // request, branch and session), and lists another person's session on the same head.
    return around(own, listable(sets, own.base_branch, undefined), null, input.features);
  }

  const resolved = input.resolve(typed);
  if (resolved === null) return { error: "not_found", target: typed };
  const pool = listable(sets, baseBranch, ownRef);
  const entries: ChangeEntry[] = [];

  if (kind === "path") {
    // The file's own node or any symbol of the file.
    const ids = new Set([resolved.id, ...resolved.symbols.slice(0, MAX_FILE_SYMBOLS)]);
    for (const cs of pool) {
      if (cs.nodes.some((n) => ids.has(n))) entries.push(entryOf(cs, "node"));
      else {
        const tier = radiusTier(cs, ids);
        if (tier !== undefined) entries.push(entryOf(cs, "radius", tier));
      }
    }
  } else {
    const file = fileIdOfSymId(resolved.id);
    const only = new Set([resolved.id]);
    for (const cs of pool) {
      if (cs.nodes.includes(resolved.id)) entries.push(entryOf(cs, "node"));
      else if (file !== undefined && cs.nodes.some((n) => fileIdOfSymId(n) === file))
        entries.push(entryOf(cs, "file"));
      else {
        const tier = radiusTier(cs, only);
        if (tier !== undefined) entries.push(entryOf(cs, "radius", tier));
      }
    }
  }

  return answerOf(typed, entries, pool, input.features);
}

/**
 * Looks a target up in the local index. A node id or `path:line` that the index does not hold is `null`; a plain
 * path always resolves (to the file's id and its symbols when the index holds it), because a file another change
 * adds may not exist in this checkout. An absolute path inside `root` is made relative first.
 */
export function storeResolver(store: Store, root: string): (target: string) => ResolvedTarget | null {
  return (target) => {
    let t = target.trim().replace(/\\/g, "/");
    if (isAbsolute(t)) {
      const rel = relative(root, t).replace(/\\/g, "/");
      if (rel !== "" && !rel.startsWith("..")) t = rel;
    }
    t = t.replace(/^\.\//, "");
    const info = nodeInfo(store, t);
    if (info !== null) {
      const node = info.node;
      if ("fileId" in node) return { id: node.id, path: pathOfFileId(node.fileId), symbols: [] };
      const symbols = store
        .effectiveSymbols({ fileId: node.id })
        .map((s) => s.id)
        .sort(byCode)
        .slice(0, MAX_FILE_SYMBOLS);
      return { id: node.id, path: node.path, symbols };
    }
    if (targetKind(t) !== "path") return null;
    const repo = safeRepo(store);
    return repo === undefined ? null : { id: fileId(repo, t), path: t, symbols: [] };
  };
}

/**
 * The text a team server supplied (`owner`, the head branch, ids and node ids) passed through `untrustedText`: owner
 * and head branch at 60 characters, ids at the protocol's 1,024 so that an id is never cut short.
 */
export function cleanChanges<T extends ChangesResult>(result: T): T {
  if ("error" in result) return { ...result, target: untrustedText(result.target, MAX_STRING_LENGTH) };
  const id = (s: string): string => untrustedText(s, MAX_STRING_LENGTH);
  return {
    ...result,
    changes: result.changes.map((c) => ({
      ...c,
      id: id(c.id),
      owner: untrustedText(c.owner),
      ref: untrustedText(c.ref),
    })),
    collisions: result.collisions.map((c) => ({ ...c, a: id(c.a), b: id(c.b), nodes: c.nodes.map(id) })),
    cross_repo: (result.cross_repo ?? []).map((f) => ({
      ...f,
      method: untrustedText(f.method),
      path: untrustedText(f.path, MAX_STRING_LENGTH),
      ...(f.repo === undefined ? {} : { repo: untrustedText(f.repo, MAX_STRING_LENGTH) }),
    })),
  };
}

export interface ChangesFromCacheOptions {
  /** The work tree root, for the current branch and its base. */
  root: string;
  cache: TeamCache;
  target?: string;
  /** Looks a target up in the local index (`storeResolver`); without it a target other than `pr:` is `not_found`. */
  resolve?: (target: string) => ResolvedTarget | null;
  /** For tests: the clock. Default `Date.now`. */
  now?: number;
}

/** The answer of `codeplumb changes` and `codeplumb_changes` from the local team cache, cleaned for printing, with the cache's age. */
export function changesFromCache(
  o: ChangesFromCacheOptions,
): ChangesError | (ChangesAnswer & { cache_age_s: number | null }) {
  const sets = readChangeSetsFull(o.cache);
  const answer = changesFor({
    ...(o.target === undefined ? {} : { target: o.target }),
    sets,
    ownRef: currentBranch(o.root),
    baseBranch: currentBaseBranch(o.root, sets),
    resolve: o.resolve ?? (() => null),
    features: readTeamFeatures(o.cache),
  });
  const clean = cleanChanges(answer);
  return "error" in clean ? clean : { ...clean, cache_age_s: cacheAgeSeconds(o.cache, o.now) ?? null };
}
