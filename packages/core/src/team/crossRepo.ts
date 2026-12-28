import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  type CrossRepoKey,
  type CrossRepoMatch,
  type EndpointRecord,
  LIMITS,
  readCrossRepoMatches,
  supports,
} from "@codeplumb/protocol";
import Database from "better-sqlite3";
import { loadConfig } from "../config/index.js";
import { teamCrossRepoOn } from "../config/team.js";
import { isIndexable, MAX_FILE_BYTES, skipReasonOfText } from "../discover/index.js";
import { CodePlumbError } from "../errors.js";
import { fileId } from "../ids.js";
import { indexRepo } from "../indexer.js";
import type { CodePlumbPaths } from "../paths/index.js";
import { type ReviewDiff, reviewChangedLines, reviewWorkingTree } from "../review/diff.js";
import { openStore, type Store } from "../store/index.js";
import type { AdapterNodeRecord } from "../types.js";
import { currentBaseBranch, mergeBase } from "./branches.js";
import { readChangeSetsFull, type TeamCache } from "./cache.js";
import type { ChangesAnswer } from "./changes.js";
import { type TeamClient, teamClient } from "./client.js";
import {
  CROSS_REPO_ACTION_MAX_TOUCHED,
  MAX_PASS_CHANGED,
  type PassInput,
  type PassResult,
  type PassRunner,
  removeScratchFiles,
  sweepCrossRepoScratch,
} from "./crossRepoPass.js";
import { buildEndpointRecords } from "./endpoints.js";
import {
  baseSources,
  type MovedPlan,
  movedFiles,
  movedPlan,
  sameTree,
  servedRecords,
} from "./movedRoutes.js";
import { resolveTeamTarget } from "./resolve.js";
import { untrustedText } from "./untrusted.js";
import { buildChangeSet, type ChangeSetInput, inRepo, withHeadStore } from "./upload.js";

// Callers in other repositories (spec section 20, "Endpoint records and the cross-repo lookup"): which endpoints this
// repository's change set serves or calls, asked of the team server as keys, and what the matches say. The answer is
// untrusted: it is read with `readCrossRepoMatches`, folded here, and every name in it is cleaned or shown in a code
// span by whoever prints it. Nothing here prints, and a lookup that fails throws one error for the caller to log.

/** What the other repositories do with an endpoint of this one: they call it, or they serve it. */
export type CrossRepoRole = "calls" | "serves";

/**
 * One line of the answer. `role` is what the OTHER repository does: `calls` for an endpoint this repository serves,
 * `serves` for one it calls. `possible` is true when no match behind the line is certain (the other repository's call
 * has an unread base URL, or this repository's own call has).
 *
 * Two forms. Named (the readers are the asking repository's own): `repo`, `main` (its main holds the record) and `prs`
 * (open pull requests that change it, ascending). A `serves` line is kept only when a pull request changes the
 * endpoint. Counted (anyone else may read it): `repos` only, never a name or a number.
 *
 * `removed` is true on a `calls` line about an endpoint this repository serves at its merge base and no longer does:
 * the line says the endpoint "is removed here" and who calls it.
 */
export interface CrossRepoFinding {
  role: CrossRepoRole;
  method: string;
  /** `/users/{}`: the key's segments joined; never a host, a query string or a parameter name. */
  path: string;
  possible: boolean;
  repo?: string;
  main?: boolean;
  prs?: number[];
  repos?: number;
  removed?: true;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const keyText = (k: CrossRepoKey): string => JSON.stringify([k.side, k.method, k.segs]);

/**
 * Whether the served record `s` still answers for the base record `b`. The team server matches by subsumption: a
 * record covers a key when its method is `*` or the key's and the paths have the same length with every segment of the
 * record `{}` or equal to the key's. So `GET /posts/me` is still served by `GET /posts/{}`, and `GET /posts/{}` by
 * `* /posts/{}`. A base key with method `*` is also kept while any served record has the same segments (a route that
 * went from any method to one method is narrowed, not removed). A parameter route replaced by one literal route is
 * removed: the literal does not cover the parameter.
 */
export function stillServed(
  s: { method: string; segs: readonly string[] },
  b: { method: string; segs: readonly string[] },
): boolean {
  return (
    (s.method === "*" || s.method === b.method || b.method === "*") &&
    s.segs.length === b.segs.length &&
    s.segs.every((seg, i) => seg === "{}" || seg === b.segs[i])
  );
}

/**
 * The keys of one lookup, one per side, method and path, as `{ side, method, segs }` and nothing else. The server
 * answers nothing wider than what this repository uploads in a change set, so the keys come from its records. A
 * record gives a key when it counts as changed: its symbol is in `changed` or, when it has no symbol, its file is. An
 * unchanged route in a touched file gives none, so an added or altered endpoint or call is asked about. What stays
 * wide: a record with no symbol counts by its file.
 *
 * Two cases the change set's records cannot show are given as `alsoChanged` (see `alsoChangedRecords`): a route whose
 * registration line the change edits while its handler (a named one, in another file) is untouched, and a route in a
 * file the change does not touch whose handler the change alters. Each such `serves` record counts as changed. They
 * are records the repository's `main` already holds, so no upload carries them. Nothing else about a route in an
 * untouched file, or an edit on another line of its file, gives a key.
 *
 * `sides` adds the base of the change, as the `serves` records at the merge base of the files the change modifies or
 * deletes (`base`) and every `serves` record of the whole head graph (`served`). With both, a head `serves` record
 * whose key is in no base record counts as changed whatever its symbol (a path or method new on the registration
 * line), and every key of a base record that no served record has is a removed key (`removed[i]` is true; it is never
 * `possible`). The caller passes `sides` only when neither side was cut at a limit and the base pass succeeded; a
 * removed route is never guessed. Without `sides` the keys and their order are those of the head records alone and
 * `removed` is all false.
 *
 * At most `LIMITS.cross_repo_keys`: removed keys first, then `serves` before `calls`, then by method and path. Changed
 * keys keep a quarter of the limit (or all of them when fewer), so removed keys cannot crowd them out; the slots one
 * group does not use go to the other.
 * `possible[i]` is true when every record behind key `i` is a call whose base URL was not read.
 */
export function crossRepoKeys(
  records: readonly EndpointRecord[],
  changed: ReadonlySet<string>,
  sides?: { base: readonly EndpointRecord[]; served: readonly EndpointRecord[] },
  opts: { alsoChanged?: readonly EndpointRecord[] } = {},
): { keys: CrossRepoKey[]; possible: boolean[]; removed: boolean[] } {
  const keyOf = (r: EndpointRecord): CrossRepoKey => ({ side: r.side, method: r.method, segs: r.segs });
  const baseKeys = new Set(
    (sides?.base ?? []).filter((r) => r.side === "serves").map((r) => keyText(keyOf(r))),
  );
  const found = new Map<string, { key: CrossRepoKey; removed: boolean; possible: boolean }>();
  for (const r of records) {
    const key = keyOf(r);
    const id = keyText(key);
    const isNew = sides !== undefined && r.side === "serves" && !baseKeys.has(id);
    if (!isNew && !(r.symbol_id !== null ? changed.has(r.symbol_id) : changed.has(r.file_id))) continue;
    const known = found.get(id);
    found.set(id, {
      key,
      removed: false,
      possible: (known?.possible ?? true) && r.base_unread === true,
    });
  }
  for (const r of opts.alsoChanged ?? []) {
    if (r.side !== "serves") continue;
    const key = keyOf(r);
    const id = keyText(key);
    const known = found.get(id);
    found.set(id, { key, removed: false, possible: (known?.possible ?? true) && r.base_unread === true });
  }
  if (sides !== undefined) {
    const served = sides.served.filter((r) => r.side === "serves");
    for (const r of sides.base) {
      const key = keyOf(r);
      const id = keyText(key);
      if (r.side !== "serves" || found.has(id) || served.some((s) => stillServed(s, r))) continue;
      found.set(id, { key, removed: true, possible: false });
    }
  }
  const sorted = [...found.values()].sort(
    (a, b) =>
      Number(b.removed) - Number(a.removed) ||
      Number(a.key.side === "calls") - Number(b.key.side === "calls") ||
      cmp(keyText(a.key), keyText(b.key)),
  );
  const gone = sorted.filter((t) => t.removed);
  const kept = sorted.filter((t) => !t.removed);
  const reserved = Math.min(kept.length, Math.floor(LIMITS.cross_repo_keys / 4));
  const first = gone.slice(0, LIMITS.cross_repo_keys - reserved);
  const top = [...first, ...kept.slice(0, LIMITS.cross_repo_keys - first.length)];
  return {
    keys: top.map((t) => t.key),
    possible: top.map((t) => t.possible),
    removed: top.map((t) => t.removed),
  };
}

/**
 * What the matches say. A match of the asking repository itself, a match on the wrong side and a duplicate are
 * dropped. A certain and a possible match for the same repository and key collapse to the certain one. In the named
 * form (`names`) there is one finding per key and repository; in the counted form one per key and certainty, with the
 * number of repositories. Order follows the keys, then the repository name. A key marked in `removed` (the endpoint is
 * gone from this repository) gives `calls` findings with `removed: true`, and only those.
 */
export function foldCrossRepo(
  matches: readonly CrossRepoMatch[],
  keys: readonly CrossRepoKey[],
  possible: readonly boolean[],
  opts: { repo: string; names: boolean },
  removed: readonly boolean[] = [],
): CrossRepoFinding[] {
  const self = opts.repo.toLowerCase();
  // key index -> repo -> what is known
  const byKey = new Map<number, Map<string, { certain: boolean; main: boolean; prs: Set<number> }>>();
  for (const m of matches) {
    const key = keys[m.key];
    if (key === undefined || m.role === key.side || m.repo.toLowerCase() === self) continue;
    const repos = byKey.get(m.key) ?? new Map();
    const seen = repos.get(m.repo) ?? { certain: false, main: false, prs: new Set<number>() };
    if (possible[m.key] !== true && m.base_unread !== true) seen.certain = true;
    if (m.pr === null) seen.main = true;
    else seen.prs.add(m.pr);
    repos.set(m.repo, seen);
    byKey.set(m.key, repos);
  }
  const out: CrossRepoFinding[] = [];
  for (const index of [...byKey.keys()].sort((a, b) => a - b)) {
    const key = keys[index] as CrossRepoKey;
    const role: CrossRepoRole = key.side === "serves" ? "calls" : "serves";
    const path = `/${key.segs.join("/")}`;
    const gone = removed[index] === true && role === "calls" ? ({ removed: true } as const) : {};
    const repos = [...(byKey.get(index) ?? [])]
      // A `serves` line is about a changed endpoint: only a repository with an open pull request on it counts.
      .filter(([, seen]) => role === "calls" || seen.prs.size > 0)
      .sort((a, b) => cmp(a[0], b[0]));
    if (opts.names) {
      for (const [repo, seen] of repos) {
        out.push({
          role,
          method: key.method,
          path,
          possible: !seen.certain,
          repo,
          main: seen.main,
          prs: [...seen.prs].sort((a, b) => a - b),
          ...gone,
        });
      }
      continue;
    }
    for (const certain of [true, false]) {
      const n = repos.filter(([, seen]) => seen.certain === certain).length;
      if (n > 0) out.push({ role, method: key.method, path, possible: !certain, repos: n, ...gone });
    }
  }
  return out;
}

/** One line a failed lookup logs: a fixed phrase for the kind of failure, never the token or any text of the answer. */
export function crossRepoReason(err: unknown): string {
  if (!(err instanceof CodePlumbError)) return "the answer could not be read";
  const status = err.answer?.status;
  if (err.code === "team_unauthorized") return "the token was not accepted (401)";
  if (err.code === "team_forbidden") return "the request was refused (403)";
  if (err.code === "team_unreachable") return "the server could not be reached in time";
  if (err.code === "team_protocol") return "the server does not speak this protocol version";
  if (err.code === "team_config") return "no team is set up";
  if (status === 404) return "the lookup was not found (404)";
  if (status === 413) return "the request was too large (413)";
  if (status === 429) return "too many requests (429)";
  if (status !== undefined && status >= 500) return `the server failed (${status})`;
  return "the answer was too large or not valid";
}

/** Whether the server the client talks to speaks protocol 7 (call `client.ready()` first). */
export function crossRepoSupported(client: TeamClient): boolean {
  const max = client.serverProtocol();
  return supports(max, "endpoints") && supports(max, "POST /v1/cross-repo");
}

/**
 * Asks the server which other repositories call or serve the keys; the caller has checked `crossRepoSupported`.
 * Returns `[]` with no key. Throws a `CodePlumbError`, or any error of a malformed answer,
 * for every failure: the caller logs `crossRepoReason(err)` and shows nothing.
 */
export async function lookupCrossRepo(
  client: TeamClient,
  input: {
    repo: string;
    keys: readonly CrossRepoKey[];
    possible: readonly boolean[];
    names: boolean;
    removed?: readonly boolean[];
  },
): Promise<CrossRepoFinding[]> {
  if (input.keys.length === 0) return [];
  const answer = await client.crossRepo({ repo: input.repo, keys: input.keys });
  const matches = readCrossRepoMatches(answer, input.keys.length);
  return foldCrossRepo(
    matches,
    input.keys,
    input.possible,
    { repo: input.repo, names: input.names },
    input.removed,
  );
}

/** The most files a change may touch for the base pass of `ownEndpointRecords` to run. */
export const CROSS_REPO_BASE_MAX_TOUCHED = 200;
/** The most files the local index may hold for the base pass to run. */
export const CROSS_REPO_BASE_MAX_FILES = 5000;
/** The least time (ms) that must remain of the lookup's budget for the base pass to start. */
export const CROSS_REPO_BASE_MIN_MS = 1500;
/** The largest store (bytes) the base pass copies. A first guess: a copy of a larger one cannot finish in time. */
export const CROSS_REPO_BASE_MAX_STORE_BYTES = 64 * 1024 * 1024;
/** The time (ms) of the budget the base pass leaves for the request: the child is stopped this much before the end. */
export const CROSS_REPO_BASE_MARGIN_MS = 500;

/**
 * The Action's lookup (`codeplumb team cross-repo`) has a long budget: its caller's time limit, 180 s (the Action's
 * child limit) when the caller names none. Its base pass runs in the same stoppable child as the local one. Time, not
 * size, decides whether it runs: it gets `min(limit - used - reserve, cap)` and is skipped when that is under
 * `CROSS_REPO_BASE_MIN_MS`. Measured with the built CLI on a developer machine (head index = the fresh index of `HEAD`
 * the lookup builds, base pass = the child, 5 to 77 touched files); a hosted runner is slower than that machine, which
 * is why the clock and not a file count is the guard. They were taken when the pass still copied the store first:
 *
 *   repository   files indexed   store    head index   base pass
 *   hono               417        5 MB       2.9 s       0.7 s
 *   nest             2,415       36 MB       9.8 s       1.6 to 3.2 s
 *   this one         1,711       45 MB      19.2 s       3.8 s
 *   strapi           6,458       96 MB      26.7 to 30.8 s  4.6 to 8.7 s
 *
 * The pass costs about 0.15 to 0.3 of the head index and grows with the files indexed, not with the touched files.
 */
export const CROSS_REPO_ACTION_LIMIT_MS = 180_000;
/** The most time (ms) the base pass child gets (killed then): 7 times the slowest measured pass, a third of the limit. */
export const CROSS_REPO_ACTION_PASS_MAX_MS = 60_000;
/** The time (ms) kept after the base pass for the request to the team server (10 s) and for printing, with margin. */
export const CROSS_REPO_ACTION_RESERVE_MS = 30_000;

/**
 * Why the base pass of the Action's lookup did not give removed routes: the time left was too short or the child ran out
 * of it (`slow`), or the pull request modifies or deletes more than `CROSS_REPO_ACTION_MAX_TOUCHED` files (`many`).
 * `unread` is given when the child answered nothing while routes may have moved from another file.
 * `large` (a repository too large to check) is not given since the pass stopped copying the store.
 */
export type CrossRepoSkip = "large" | "slow" | "many" | "unread";

/**
 * The time (ms) the base pass child gets, or less than `CROSS_REPO_BASE_MIN_MS` when it should not start:
 * `min(limit - used - reserve, cap)`.
 */
export function basePassBudget(o: {
  limitMs: number;
  usedMs: number;
  reserveMs?: number;
  capMs?: number;
}): number {
  return Math.min(
    o.limitMs - o.usedMs - (o.reserveMs ?? CROSS_REPO_ACTION_RESERVE_MS),
    o.capMs ?? CROSS_REPO_ACTION_PASS_MAX_MS,
  );
}

let scratchCount = 0;

/**
 * The base pass itself, run by the child process `codeplumb team base-pass` (never in the process that asked): the
 * `records` of the touched files, `served` (every `serves` record of the repository) and `base` (the `serves` records
 * of the files the change modifies or deletes at the merge base). The user's store is never written: everything is read
 * from a scratch copy of it.
 *
 * The user's store is opened read-only and copied with `VACUUM INTO` to `input.scratchPath`; the copy is opened with a
 * throwaway overlay. The touched files (a deleted one too, so its rows leave the copy) are re-indexed into its
 * working layer first, so the head state is the working tree itself and does not depend on when the user's index last
 * ran, and the parse errors of those files are known. Then `records`, `served` and `alsoChanged` are read, and only then
 * `baseServesRecords` writes the base blobs into the same copy. The parse cache is read, never written. The copy is
 * closed and deleted (with its `-wal` and `-shm` files) in `finally`. Null (head keys only) when the change is over
 * the file limit, a touched file did not parse, a record list is over its limit, a modified file is one the index
 * skips, or `baseServesRecords` finds one with no row.
 *
 * With `input.store` (the Action's lookup) the limit is `CROSS_REPO_ACTION_MAX_TOUCHED` files, and only `base` is
 * built: the caller has the head's records, `served` and `alsoChanged` already, so the answer holds them empty. The store
 * is then the caller's throwaway index of `HEAD`, so the base is written into it directly: no copy, and it is never
 * deleted here.
 */
export async function runBasePass(paths: CodePlumbPaths, input: PassInput): Promise<PassResult | null> {
  const maxFiles = input.store === undefined ? CROSS_REPO_BASE_MAX_TOUCHED : CROSS_REPO_ACTION_MAX_TOUCHED;
  if (input.files.length > maxFiles || !fs.existsSync(paths.dbPath)) return null;
  const diff: ReviewDiff = {
    base: input.mergeBase,
    head: "working-tree",
    mergeBase: input.mergeBase,
    files: input.files,
    changes: [],
    importChanges: [],
  };
  const config = loadConfig(paths);
  // A modified file the index skips as it is now in the working tree (generated, minified, too large, a symlink) may
  // still have a stale row in the copy, and would read as having lost every route: give no base.
  for (const f of input.files) {
    if (f.status !== "M" || !isIndexable(f.path, config)) continue;
    const abs = path.join(paths.root, f.path);
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink() || st.size > MAX_FILE_BYTES) return null;
    if (skipReasonOfText(f.path, fs.readFileSync(abs, "utf8")) !== undefined) return null;
  }
  // The Action's lookup (`input.store`): the store of its fresh index of `HEAD`, which the caller throws away. The
  // touched files are in it as they are at the head, and it uses only `base`.
  if (input.store !== undefined) {
    const head = openStore(paths.dbPath, { overlayPath: ":memory:", repo: paths.repo });
    try {
      let plan: MovedPlan | null = null;
      let headServed: EndpointRecord[] | null = null;
      let movedFailed = false;
      if (input.moved === true) {
        try {
          plan = movedPlan(head, paths, { ...diff, head: "HEAD" });
          // Read before the base is written into the store.
          headServed = plan === null ? null : servedRecords(head, paths.repo);
        } catch {
          movedFailed = true;
        }
      }
      const parseErrors: string[] = [];
      const only = await baseServesRecords(head, paths, diff, {
        parseCacheReadOnly: true,
        ...(plan === null ? {} : { also: plan, parseErrors }),
      });
      if (only === null) return null;
      const answer: PassResult = { records: [], served: [], base: only, alsoChanged: [] };
      if (plan !== null) {
        const moved =
          headServed === null || parseErrors.length > 0
            ? null
            : movedFiles(head, paths.repo, plan, headServed);
        if (moved === null) movedFailed = true;
        else {
          const files = new Set(moved.files);
          answer.records = (headServed as EndpointRecord[]).filter((r) => files.has(r.file_id));
          answer.base = [...only, ...moved.base];
        }
      }
      return movedFailed ? { ...answer, movedFailed: true } : answer;
    } finally {
      head.close();
    }
  }
  removeScratchFiles(input.scratchPath);
  let real: Database.Database | undefined;
  let scratch: Store | undefined;
  try {
    real = new Database(paths.dbPath, { readonly: true, fileMustExist: true, timeout: 5000 });
    real.prepare("VACUUM INTO ?").run(input.scratchPath);
    real.close();
    real = undefined;
    scratch = openStore(input.scratchPath, { overlayPath: ":memory:", repo: paths.repo });
    const touched = input.files.map((f) => fileId(paths.repo, f.path));
    const index = await indexRepo(paths, {
      layer: "working",
      files: input.files.map((f) => f.path),
      store: scratch,
      runIndexers: false,
      precise: false,
      parseCacheReadOnly: true,
      noSiblings: true,
    });
    const set = new Set(input.files.map((f) => f.path));
    if (index.parseErrors.some((e) => set.has(e.file))) return null;
    const built = buildEndpointRecords(
      scratch.effectiveAdapterNodesOfFiles(touched),
      scratch.effectiveEdgesOfFiles(touched).filter((e) => inRepo(e.src, paths.repo)),
      { name: "endpoint_records_change_set" },
    );
    if (built.warning !== undefined) return null;
    const served = servedRecords(scratch, paths.repo);
    if (served === null) return null;
    // Read before the base blobs are written into the copy. A failure here only loses these keys.
    let alsoChanged: EndpointRecord[] = [];
    // One file can hold many routes: each is read and hashed once.
    const unchanged = new Map<string, boolean>();
    const current = (id: string): boolean => {
      let known = unchanged.get(id);
      if (known === undefined) {
        known = isCurrent(scratch as Store, paths.root, id);
        unchanged.set(id, known);
      }
      return known;
    };
    try {
      alsoChanged = alsoChangedRecords(scratch, paths.repo, {
        touched,
        changed: new Set(input.changed),
        lines: reviewChangedLines(paths, input.mergeBase, null),
        current,
      });
    } catch {
      alsoChanged = [];
    }
    const base = await baseServesRecords(scratch, paths, diff, { parseCacheReadOnly: true });
    return base === null ? null : { records: built.records, served, base, alsoChanged };
  } finally {
    real?.close();
    scratch?.close();
    removeScratchFiles(input.scratchPath);
  }
}

/** Whether the file `id` on disk still has the bytes `store` indexed (the indexer's hash); a missing file does not. */
function isCurrent(store: Store, root: string, id: string): boolean {
  const file = store.effectiveFile(id);
  if (file === undefined) return false;
  try {
    const bytes = fs.readFileSync(path.join(root, file.path));
    return createHash("sha256").update(bytes).digest("hex") === file.contentHash;
  } catch {
    return false;
  }
}

/** Whether the user's index can be trusted for a removal: not too big to copy, and built from the commit at `HEAD`. */
function indexIsUsable(store: Store, paths: CodePlumbPaths): boolean {
  const size =
    (store.db.pragma("page_count", { simple: true }) as number) *
    (store.db.pragma("page_size", { simple: true }) as number);
  if (size > CROSS_REPO_BASE_MAX_STORE_BYTES) return false;
  const files = (
    store.db.prepare("SELECT count(DISTINCT id) AS n FROM files WHERE deleted = 0").get() as { n: number }
  ).n;
  if (files > CROSS_REPO_BASE_MAX_FILES) return false;
  const recorded = store.headSha(paths.repo);
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: paths.root, encoding: "utf8" });
  return recorded !== undefined && head.status === 0 && head.stdout.trim() === recorded;
}

/**
 * The endpoint records of the files this checkout's branch changes since it left `baseBranch` (the committed changes
 * and the tracked files edited since), built by `buildEndpointRecords` from the local index, which is the builder an
 * upload uses. Null when the branch has no merge base. `changed` holds the ids of the changed symbols (added, altered or removed, from `reviewWorkingTree`) and of the touched files.
 *
 * `base` and `served` come from the base pass, which `opts.pass` runs in a child process (`spawnPassRunner`; see
 * `runBasePass` for what it does on a scratch copy of the store); with them, `records` are those of the working tree as
 * the copy read it. They are null, and `records` are the index's as they are, so the lookup asks about head keys only,
 * when: there is no `opts.pass`, the records were cut at their limit, the change touches more than
 * `CROSS_REPO_BASE_MAX_TOUCHED` files, the index holds more than `CROSS_REPO_BASE_MAX_FILES`, the store is over
 * `CROSS_REPO_BASE_MAX_STORE_BYTES`, the index was not built from the commit at `HEAD`, less than
 * `CROSS_REPO_BASE_MIN_MS` of the budget remains, no file is modified or deleted, or the pass answered nothing (too
 * slow, failed, not valid, a doubt). The child gets the time left minus `CROSS_REPO_BASE_MARGIN_MS` and is killed at
 * its end. `alsoChanged` (see `alsoChangedRecords`) is the pass's too, read from the copy, where the touched files are
 * indexed as the working tree holds them, so its lines match the diff's: empty without a pass, since the user's index
 * may not hold the working tree's lines. `opts.step` is the budget's check (`addCrossRepo`): it yields a turn, throws when the time is up and
 * answers the milliseconds left; a throw of it is not swallowed.
 */
export async function ownEndpointRecords(
  store: Store,
  paths: CodePlumbPaths,
  baseBranch: string,
  opts: { step?: () => Promise<number>; pass?: PassRunner } = {},
): Promise<{
  records: EndpointRecord[];
  changed: Set<string>;
  base: EndpointRecord[] | null;
  served: EndpointRecord[] | null;
  alsoChanged: EndpointRecord[];
} | null> {
  const mb = mergeBase(paths.root, baseBranch, "HEAD");
  if (mb === null) return null;
  // The changed symbols come from parsing the touched files on both sides, as the change set does: no index pass.
  const diff = await reviewWorkingTree(paths, mb);
  const touched = diff.files.map((f) => fileId(paths.repo, f.path));
  const found = buildEndpointRecords(
    store.effectiveAdapterNodesOfFiles(touched),
    store.effectiveEdgesOfFiles(touched).filter((e) => inRepo(e.src, paths.repo)),
    { name: "endpoint_records_change_set" },
  );
  const changed = new Set([...diff.changes.map((c) => c.id), ...touched]);
  const own = { records: found.records, changed, base: null, served: null, alsoChanged: [] };
  const left = opts.step === undefined ? Number.POSITIVE_INFINITY : await opts.step();
  if (
    opts.pass === undefined ||
    found.warning !== undefined ||
    !diff.files.some((f) => f.status === "M" || f.status === "D") ||
    diff.files.length > CROSS_REPO_BASE_MAX_TOUCHED ||
    left < CROSS_REPO_BASE_MIN_MS
  )
    return own;
  let ok = false;
  try {
    ok = indexIsUsable(store, paths);
  } catch {
    ok = false;
  }
  if (!ok) return own;
  const scratchPath = path.join(paths.dataDir, `crossrepo-${process.pid}-${++scratchCount}.db`);
  try {
    const pass = await opts.pass(
      {
        mergeBase: diff.mergeBase,
        files: diff.files,
        changed: diff.changes.map((c) => c.id).slice(0, MAX_PASS_CHANGED),
        scratchPath,
      },
      left - CROSS_REPO_BASE_MARGIN_MS,
    );
    return pass === null
      ? own
      : {
          records: pass.records,
          changed,
          base: pass.base,
          served: pass.served,
          alsoChanged: pass.alsoChanged,
        };
  } catch {
    return own;
  } finally {
    removeScratchFiles(scratchPath);
  }
}

/**
 * The `serves` records of the routes a change alters in a way the change set's own records do not show, built by
 * `buildEndpointRecords` from `store` (an index of the head the change leads to; its endpoint nodes carry the line of
 * their registration, `data.line`):
 *
 * - a route of a touched file (`touched`, file ids) whose registration line is one of the `lines` the change edits (the
 *   head-side ranges of `reviewChangedLines`, by path). An edit on another line of the file, or on a later line of a
 *   registration that spans several, gives nothing; a node with no line (a file-based route) gives nothing either, and
 *   neither does a line that endpoints with more than one distinct path or handler share (a chained call).
 * - a route of the repository whose handler (a `handles` edge) is a symbol in `changed`, whatever file the route is in.
 *   A route in a file the change does not touch is left out when `current` says its file is no longer what `store`
 *   indexed, since the route may be gone.
 *
 * `[]` when the records are over their limit. Pure reading: nothing is written.
 */
export function alsoChangedRecords(
  store: Store,
  repo: string,
  input: {
    touched: readonly string[];
    changed: ReadonlySet<string>;
    lines: ReadonlyMap<string, readonly (readonly [number, number])[]>;
    current?: (fileId: string) => boolean;
  },
): EndpointRecord[] {
  const touched = new Set(input.touched);
  const rangesOf = new Map<string, readonly (readonly [number, number])[]>();
  for (const [p, ranges] of input.lines) {
    const id = fileId(repo, p);
    if (touched.has(id)) rangesOf.set(id, ranges);
  }
  const handled = new Set<string>();
  if (input.changed.size > 0) {
    for (const e of store.effectiveEdges({ kind: ["handles"] })) {
      if (inRepo(e.src, repo) && input.changed.has(e.dst)) handled.add(e.src);
    }
  }
  const all = store.effectiveAdapterNodes({ kind: "endpoint" }).filter((n) => inRepo(n.fileId, repo));
  // A chained call (`app.get(a, h).post(b, k)`) records the line of the chain's start for every route in it, so a line
  // that endpoints with more than one distinct path or more than one distinct handler share says nothing about any one
  // of them (one path and one handler with several methods, `app.on(["GET", "POST"], "/f", h)`, is one registration).
  const pathsAt = new Map<string, Set<string>>();
  const handlersAt = new Map<string, Set<string>>();
  const lineOf = (n: AdapterNodeRecord): number | undefined =>
    typeof n.data.line === "number" && Number.isInteger(n.data.line) ? n.data.line : undefined;
  for (const n of all) {
    const line = lineOf(n);
    if (line === undefined) continue;
    const key = `${n.fileId}:${line}`;
    const set = pathsAt.get(key) ?? new Set<string>();
    set.add(String(n.data.routePath ?? n.data.path));
    pathsAt.set(key, set);
    const hs = handlersAt.get(key) ?? new Set<string>();
    hs.add(`${String(n.data.handler)}|${JSON.stringify(n.data.handlerSpan ?? null)}`);
    handlersAt.set(key, hs);
  }
  const nodes = all.filter((n) => {
    if (handled.has(n.id) && (touched.has(n.fileId) || (input.current?.(n.fileId) ?? true))) return true;
    const line = lineOf(n);
    const ranges = rangesOf.get(n.fileId);
    return (
      ranges !== undefined &&
      line !== undefined &&
      (pathsAt.get(`${n.fileId}:${line}`)?.size ?? 0) === 1 &&
      (handlersAt.get(`${n.fileId}:${line}`)?.size ?? 0) === 1 &&
      ranges.some(([from, to]) => line >= from && line <= to)
    );
  });
  if (nodes.length === 0) return [];
  const edges = store.effectiveEdgesOfFiles([...new Set(nodes.map((n) => n.fileId))]);
  const found = buildEndpointRecords(
    nodes,
    edges.filter((e) => inRepo(e.src, repo)),
    { name: "endpoint_records_change_set" },
  );
  if (found.warning !== undefined) return [];
  return found.records.filter((r) => r.side === "serves");
}

/**
 * The `serves` records the files a change modifies or deletes held at its merge base. A file the diff does not touch
 * is the same at the merge base and at the head, so indexing the base blobs of the touched files (`sources`, which win
 * over disk) into the working layer of `store` gives the state of the base for them. `store` is written to: pass a
 * throwaway one (the temporary store of `withHeadStore`), and read anything you need from its main layer first.
 * Returns `[]` when no file had a base, and null when the records are over the limit or when a modified, indexable
 * file has no row at the head (the head index skipped it, so its routes cannot be compared).
 *
 * `also` puts the rest of a comparison of moved routes into the same run (`MovedPlan`): its paths are indexed as at the
 * base, the added ones as empty, and give no record here. `parseErrors` collects the files that did not parse.
 */
export async function baseServesRecords(
  store: Store,
  paths: CodePlumbPaths,
  diff: ReviewDiff,
  opts: { parseCacheReadOnly?: boolean; also?: MovedPlan; parseErrors?: string[] } = {},
): Promise<EndpointRecord[] | null> {
  const config = loadConfig(paths);
  const wanted: string[] = [];
  for (const f of diff.files) {
    if (f.status !== "M" && f.status !== "D") continue;
    // A modified file the head index left out (generated, minified, too large, a symlink...) has no head record, so
    // every route of its base would look removed: give no base at all. Read before the base pass writes rows.
    if (
      f.status === "M" &&
      isIndexable(f.path, config) &&
      store.effectiveFile(fileId(paths.repo, f.path)) === undefined
    )
      return null;
    wanted.push(f.path);
  }
  const sources = baseSources(paths.root, diff.mergeBase, [
    ...new Set([...wanted, ...(opts.also?.before ?? [])]),
  ]);
  if (sources === null) return null;
  for (const p of opts.also?.added ?? []) sources.set(p, "");
  // Nothing had a text at the base, and nothing else is compared: there is no record to build.
  if (opts.also === undefined && [...sources.values()].every((t) => t === "")) return [];
  const index = await indexRepo(paths, {
    layer: "working",
    files: [...sources.keys()],
    sources,
    store,
    runIndexers: false,
    precise: false,
    noSiblings: true,
    ...(opts.parseCacheReadOnly === true ? { parseCacheReadOnly: true } : {}),
  });
  opts.parseErrors?.push(...index.parseErrors.map((e) => e.file));
  const ids = wanted.map((p) => fileId(paths.repo, p));
  const found = buildEndpointRecords(
    store.effectiveAdapterNodesOfFiles(ids),
    store.effectiveEdgesOfFiles(ids).filter((e) => inRepo(e.src, paths.repo)),
    { name: "endpoint_records_change_set" },
  );
  if (found.warning !== undefined) return null;
  return found.records.filter((r) => r.side === "serves");
}

/** What bounds the base pass of `buildCrossRepoOfHead`: the child that runs it and the clock it must stay within. */
export interface BasePassBound {
  /** Starts the pass in a child process (`spawnPassRunner`, with `group: true`); it kills the child at its limit. */
  pass: PassRunner;
  /** The whole time limit of the caller, in milliseconds, counted from `startedAt`. */
  limitMs: number;
  /** When the caller started, in the clock of `now` (the head index is part of the time used). */
  startedAt: number;
  /** A monotonic clock in milliseconds (`performance.now`; tests stub it). */
  now?: () => number;
  /** Other limits for a test. */
  guards?: { maxTouched?: number; passMaxMs?: number; reserveMs?: number };
}

/**
 * What the lookup of a pull request needs, built from a fresh index of `HEAD` in the temporary store of
 * `withHeadStore` (never the user's store, and never sent anywhere). `records` and `changed` are those of the change
 * set the upload would send. `served` (every `serves` record of the head) is read first, then the base pass writes the
 * base blobs of the touched files into the working layer of the same throwaway store to get `base`.
 *
 * `base` and `served` are both null, so the lookup asks about head keys only, when: the change set cut its endpoint
 * records at the limit, the head graph or the base records are over their limit, a file the change touches did not
 * parse at the head or was left out of the head index (its routes would look removed), or the base pass throws (nothing is printed for that).
 *
 * With `bound` the base pass cannot cost the lookup its answer: it runs in a child (`bound.pass`, the one of `codeplumb
 * changes`, over the temporary store) that is killed at its limit, and it is skipped, with `skipped` saying why, when
 * the change modifies or deletes more than `CROSS_REPO_ACTION_MAX_TOUCHED` files (`many`), or `basePassBudget` leaves
 * less than `CROSS_REPO_BASE_MIN_MS` or the child ran out of its time (`slow`). The child is given only the modified and deleted files. `skipped` is set only when
 * a pass was needed (a file is modified or deleted) and not run or not finished; a pass that finished with no answer (a
 * doubt, as in `runBasePass`) is not a skip. `unchecked` is then true when the pull request deletes an indexed source
 * file or modifies a file that serves a route at the head, so a removed route is possible: the caller prints the note
 * even with no other line. Without `bound` the pass runs in this process, as before.
 */
export async function buildCrossRepoOfHead(
  paths: CodePlumbPaths,
  input: ChangeSetInput,
  bound?: BasePassBound,
): Promise<{
  records: EndpointRecord[];
  changed: Set<string>;
  base: EndpointRecord[] | null;
  served: EndpointRecord[] | null;
  alsoChanged: EndpointRecord[];
  skipped?: CrossRepoSkip;
  unchecked?: true;
  /** Why routes moved from another file were not looked for, for the caller to print. */
  unmoved?: string;
}> {
  return withHeadStore(paths, { health: false }, async (store, tmpPaths, index) => {
    // Under `bound` the moved routes are found by the child, which can be stopped.
    const built = await buildChangeSet(store, tmpPaths, input, bound === undefined ? {} : { moved: false });
    const records = built.changeSet.endpoints ?? [];
    const changed = new Set(built.changeSet.nodes);
    const own = { records, changed, base: null, served: null, alsoChanged: [] as EndpointRecord[] };
    const touched = new Set(built.diff.files.map((f) => f.path));
    // A head file that did not parse may have lost its routes or their lines: nothing is said of the head's routes.
    if (index.parseErrors.some((e) => touched.has(e.file))) return own;
    // Read before the base pass writes the base blobs into the same store. A failure here only loses these keys.
    let alsoChanged: EndpointRecord[] = [];
    try {
      if (sameTree(tmpPaths.root, built.diff.head)) {
        alsoChanged = alsoChangedRecords(store, tmpPaths.repo, {
          touched: [...touched].map((p) => fileId(tmpPaths.repo, p)),
          changed,
          lines: reviewChangedLines(tmpPaths, built.diff.mergeBase, built.diff.head),
        });
      }
    } catch {
      alsoChanged = [];
    }
    let unmoved = built.warnings.find((w) => w.startsWith("routes moved "))?.replace(/^[^:]*: /, "");
    let movable = false;
    if (bound !== undefined) {
      try {
        movable = movedPlan(store, tmpPaths, built.diff) !== null;
      } catch (err) {
        unmoved = err instanceof Error ? err.message : String(err);
      }
    }
    const note = () => (unmoved === undefined ? {} : { unmoved });
    const withAlso = { ...own, alsoChanged, ...note() };
    // The base of the diff's files, and of the files whose routes moved from elsewhere: their records are in
    // `records`, so without their old paths every one of them would read as new.
    const answer = (base: EndpointRecord[], served: EndpointRecord[]) => ({
      records,
      changed,
      base: [...base, ...built.movedBase],
      served,
      alsoChanged,
      ...note(),
    });
    // A cut list of head records would make a route look removed.
    if (built.warnings.some((w) => w.startsWith("endpoints: "))) return withAlso;
    const served = servedRecords(store, tmpPaths.repo);
    if (served === null) return withAlso;
    try {
      if (bound !== undefined) {
        // Only a modified or deleted file can have lost a route (`ownEndpointRecords` says the same); any file can
        // have moved the routes of another.
        if (!movable && !built.diff.files.some((f) => f.status === "M" || f.status === "D")) return withAlso;
        const done = await boundedBase(tmpPaths, built.diff, bound, movable);
        if (done === null && !movable) return withAlso;
        if (done === null || typeof done === "string") {
          const config = loadConfig(tmpPaths);
          const serving = new Set(served.map((r) => r.file_id));
          const unchecked =
            movable ||
            built.diff.files.some(
              (f) =>
                (f.status === "D" && isIndexable(f.path, config)) ||
                ((f.status === "M" || f.status === "R") && serving.has(fileId(tmpPaths.repo, f.path))),
            );
          return {
            ...withAlso,
            skipped: done ?? "unread",
            ...(unchecked ? { unchecked: true as const } : {}),
          };
        }
        if (done.movedFailed === true) unmoved = "the base could not be compared";
        // The files whose routes moved: their head records are keys when the base has no such path.
        const answered = { ...answer(done.base, served), records: [...records, ...done.records] };
        // Too many files to compare the rest, though the removed routes of the changed files were checked.
        return done.movedSkipped === true
          ? { ...answered, skipped: "many" as const, unchecked: true as const }
          : answered;
      }
      const base = await baseServesRecords(store, tmpPaths, built.diff);
      return base === null ? withAlso : answer(base, served);
    } catch {
      return withAlso;
    }
  });
}

/**
 * The base pass of `buildCrossRepoOfHead` under `bound`: the child's answer, null for a doubt (as `runBasePass`
 * answers), or the reason the pass was skipped or stopped. With `movable` the child also looks for routes moved from
 * another file, unless the diff has more files than it takes (`movedSkipped`).
 */
async function boundedBase(
  tmpPaths: CodePlumbPaths,
  diff: ReviewDiff,
  bound: BasePassBound,
  movable: boolean,
): Promise<(PassResult & { movedSkipped?: true }) | null | CrossRepoSkip> {
  const now = bound.now ?? (() => performance.now());
  const g = bound.guards ?? {};
  const max = g.maxTouched ?? CROSS_REPO_ACTION_MAX_TOUCHED;
  // The child needs the files that can have lost a route: an added file has no base.
  const files = diff.files.filter((f) => f.status === "M" || f.status === "D");
  if (files.length > max) return "many";
  const moved = movable && diff.files.length <= max;
  if (!moved && files.length === 0) return "many";
  const budget = basePassBudget({
    limitMs: bound.limitMs,
    usedMs: now() - bound.startedAt,
    ...(g.reserveMs === undefined ? {} : { reserveMs: g.reserveMs }),
    ...(g.passMaxMs === undefined ? {} : { capMs: g.passMaxMs }),
  });
  if (budget < CROSS_REPO_BASE_MIN_MS) return "slow";
  const scratchPath = path.join(tmpPaths.dataDir, `crossrepo-${process.pid}-${++scratchCount}.db`);
  const t0 = now();
  try {
    const pass = await bound.pass(
      {
        mergeBase: diff.mergeBase,
        files,
        // The head's own `alsoChanged` is already read: the child's is not used.
        changed: [],
        scratchPath,
        store: { dataDir: tmpPaths.dataDir, repo: tmpPaths.repo, root: tmpPaths.root },
        ...(moved ? { moved: true as const } : {}),
      },
      budget,
    );
    if (pass !== null) return movable && !moved ? { ...pass, movedSkipped: true } : pass;
    // The runner answers null both for a doubt and for a child it killed: a run that used its whole time was stopped.
    return now() - t0 >= budget - 50 ? "slow" : null;
  } finally {
    removeScratchFiles(scratchPath);
  }
}

/**
 * The lines `codeplumb changes` prints for the findings, as plain text for a terminal (the names are cleaned with
 * `untrustedText`). An empty list gives no lines.
 */
export function crossRepoText(findings: readonly CrossRepoFinding[]): string[] {
  const lines: string[] = [];
  const clean = (s: string): string => untrustedText(s, 200);
  const named = (f: CrossRepoFinding): string => {
    const method = f.method === "*" ? "ANY" : f.method;
    const what = `${method} ${clean(f.path)}${f.removed === true ? " is removed here and" : ""}`;
    const repo = clean(f.repo ?? "");
    const prs = (f.prs ?? []).map((n) => `${repo}#${n}`);
    const refs = prs.join(", ");
    if (f.role === "calls") {
      const verb = f.possible ? "may be called by" : "is called by";
      if (f.main !== true) return `${what} ${verb} ${refs}.`;
      return `${what} ${verb} ${repo}.${prs.length > 0 ? ` ${refs} also ${prs.length === 1 ? "changes" : "change"} that call.` : ""}`;
    }
    const verb = f.possible ? "may be served by" : "is served by";
    if (f.main !== true) return `${what} ${f.possible ? "may be changed by" : "is changed by"} ${refs}.`;
    return `${what} ${verb} ${repo}. ${refs} ${prs.length === 1 ? "changes" : "change"} it.`;
  };
  const counted = (f: CrossRepoFinding): string => {
    const method = f.method === "*" ? "ANY" : f.method;
    const n = f.repos ?? 0;
    const others = `${n} other ${n === 1 ? "repository" : "repositories"}`;
    const gone = f.removed === true ? " is removed here and" : "";
    if (f.role === "calls")
      return `${method} ${clean(f.path)}${gone} ${f.possible ? "may be called" : "is called"} from ${others}.`;
    return `${method} ${clean(f.path)} ${f.possible ? "may be changed" : "is changed"} in ${others}.`;
  };
  const line = (f: CrossRepoFinding): string => (f.repo === undefined ? counted(f) : named(f));
  for (const [role, title] of [
    ["calls", "Callers in other repositories"],
    ["serves", "Endpoints changed in other repositories"],
  ] as const) {
    const mine = findings.filter((f) => f.role === role);
    if (mine.length === 0) continue;
    if (lines.length > 0) lines.push("");
    lines.push(`${title} (${mine.length}):`, ...mine.map((f) => `- ${line(f)}`));
  }
  return lines;
}

/** The time `codeplumb changes` and `codeplumb_changes` give the one lookup, handshake included. */
export const CHANGES_LOOKUP_MS = 3000;

/**
 * Fills `cross_repo` of the answer for the checked-out branch's own change (no target): one lookup, 3 seconds in all,
 * counted from entry (the handshake, the diff, the base pass and the request), of the endpoints in the files the branch
 * changes. It is the one network call of `codeplumb changes` and `codeplumb_changes`, made only when a team is linked
 * with a token and the server speaks protocol 7. The reader is the signed-in user on their own machine, and the server
 * answers a user token only for repositories that user may see, so the findings are named (`names: true`).
 *
 * The base pass that finds removed routes runs in a child process (`o.pass`), stopped before the limit; when it gives
 * nothing the lookup still asks about the head's keys. Any other failure (a timeout, a refusal, a bad answer, no merge
 * base) leaves the list empty and never changes anything else; `log` gets one plain line for it.
 */
export async function addCrossRepo<T extends ChangesAnswer>(
  answer: T,
  o: {
    paths: CodePlumbPaths;
    store: Store;
    cache: TeamCache;
    env?: NodeJS.ProcessEnv;
    fetch?: typeof fetch;
    timeoutMs?: number;
    /** The clock in milliseconds (tests stub it). */
    now?: () => number;
    /** Runs the base pass in a child process (`spawnPassRunner`); without it the keys are the head's only. */
    pass?: PassRunner;
    log?: (line: string) => void;
  },
): Promise<T> {
  const now = o.now ?? Date.now;
  const started = now();
  const timeoutMs = o.timeoutMs ?? CHANGES_LOOKUP_MS;
  const env = o.env ?? process.env;
  let timer: NodeJS.Timeout | undefined;
  try {
    const config = loadConfig(o.paths);
    if (!teamCrossRepoOn(config, env)) return answer;
    // A copy that an earlier run left behind (killed, or stopped at its limit) is removed even when the pass is skipped.
    sweepCrossRepoScratch(o.paths.dataDir);
    const target = resolveTeamTarget(o.paths, config, env);
    if (target === null || target.token === null) return answer;
    const baseBranch = currentBaseBranch(o.paths.root, readChangeSetsFull(o.cache));
    if (baseBranch === null) return answer;
    // One signal for the handshake and the lookup: when the time is up both requests end, and none keeps the process alive.
    const abort = new AbortController();
    const client = teamClient(o.paths, target.config, {
      env,
      timeoutMs,
      signal: abort.signal,
      ...(o.fetch === undefined ? {} : { fetch: o.fetch }),
    });
    // Synchronous work cannot be interrupted by the timer, so the clock is read before each step: one turn of the
    // event loop (a timer or an abort that is due runs), then the time left, or a throw when it is used up.
    const step = async (): Promise<number> => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      const left = timeoutMs - (now() - started);
      if (left <= 0) throw new CodePlumbError("team_unreachable", "timed out");
      return left;
    };
    const work = (async (): Promise<CrossRepoFinding[]> => {
      await client.ready();
      await step();
      if (!crossRepoSupported(client)) return [];
      const own = await ownEndpointRecords(o.store, o.paths, baseBranch, {
        step,
        ...(o.pass === undefined ? {} : { pass: o.pass }),
      });
      if (own === null) return [];
      await step();
      const { keys, possible, removed } = crossRepoKeys(
        own.records,
        own.changed,
        own.base !== null && own.served !== null ? { base: own.base, served: own.served } : undefined,
        { alsoChanged: own.alsoChanged },
      );
      return lookupCrossRepo(client, { repo: o.paths.repo, keys, possible, removed, names: true });
    })();
    work.catch(() => undefined);
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => {
          abort.abort();
          reject(new CodePlumbError("team_unreachable", "timed out"));
        },
        Math.max(0, timeoutMs - (now() - started)),
      );
    });
    return { ...answer, cross_repo: await Promise.race([work, deadline]) };
  } catch (err) {
    o.log?.(`cross-repo lookup unavailable: ${crossRepoReason(err)}`);
    return answer;
  } finally {
    clearTimeout(timer);
  }
}
