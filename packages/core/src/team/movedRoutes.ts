import { spawnSync } from "node:child_process";
import path from "node:path";
import type { EndpointRecord } from "@codeplumb/protocol";
import { loadConfig } from "../config/index.js";
import { isIndexable, MAX_FILE_BYTES, skipReasonOfText } from "../discover/index.js";
import { fileId } from "../ids.js";
import { indexRepo } from "../indexer.js";
import type { CodePlumbPaths } from "../paths/index.js";
import { type ReviewDiff, readBlobText } from "../review/diff.js";
import { openStore, type Store } from "../store/index.js";
import { BASE_FALLBACK_MAX_READS, GATE_GIT_TIMEOUT_MS, readBlobs } from "../suppress/base.js";
import { removeScratchFiles } from "./crossRepoPass.js";
import { buildEndpointRecords } from "./endpoints.js";

/**
 * Routes a change moves without touching the file that registers them: a mount prefix edited in another file changes
 * their paths (spec section 20, "Endpoint records and the cross-repo lookup"). Found by comparing the endpoint paths of
 * the index of the head with those of the same index with the diff's files as they were at the merge base.
 */

/**
 * The text each of `wanted` had at `mergeBase`; empty for one that had no text the indexer would read, so it counts as
 * absent at the base and does not keep its head version. Null when git cannot say: one `git show` per file of a git
 * that does not answer would have no bound.
 */
export function baseSources(
  root: string,
  mergeBase: string,
  wanted: readonly string[],
): Map<string, string> | null {
  const specOf = (p: string): string => `${mergeBase}:${p}`;
  // One `git cat-file --batch` for all of them; a path it does not answer is read on its own, up to
  // `BASE_FALLBACK_MAX_READS` of them.
  let blobs: Map<string, string | undefined>;
  try {
    blobs = readBlobs(root, wanted.map(specOf), GATE_GIT_TIMEOUT_MS);
  } catch {
    return null;
  }
  if (wanted.filter((p) => !blobs.has(specOf(p))).length > BASE_FALLBACK_MAX_READS) return null;
  const sources = new Map<string, string>();
  for (const p of wanted) {
    const spec = specOf(p);
    const text = blobs.has(spec) ? blobs.get(spec) : readBlobText(root, mergeBase, p);
    const read =
      text !== undefined &&
      Buffer.byteLength(text) <= MAX_FILE_BYTES &&
      skipReasonOfText(p, text) === undefined;
    sources.set(p, read ? text : "");
  }
  return sources;
}

/** Whether the checkout's `HEAD` and `ref` hold the same tree: an index of the checkout is then an index of `ref`. */
export function sameTree(root: string, ref: string): boolean {
  const tree = (r: string): string | undefined => {
    const out = spawnSync("git", ["rev-parse", "--verify", "--quiet", "--end-of-options", `${r}^{tree}`], {
      cwd: root,
      encoding: "utf8",
    });
    return out.status === 0 ? out.stdout.trim() : undefined;
  };
  const head = tree("HEAD");
  return head !== undefined && head === tree(ref);
}

/** Every `serves` record of `repo` in `store`, or null when they are over their limit. */
export function servedRecords(store: Store, repo: string): EndpointRecord[] | null {
  const prefix = fileId(repo, "");
  const found = buildEndpointRecords(
    store.effectiveAdapterNodes({ kind: "endpoint" }).filter((n) => n.fileId.startsWith(prefix)),
    [],
    { name: "endpoint_records" },
  );
  if (found.warning !== undefined) return null;
  return found.records.filter((r) => r.side === "serves");
}

/** The methods and paths each file serves. */
function pathsByFile(records: readonly EndpointRecord[]): Map<string, string> {
  const by = new Map<string, Set<string>>();
  for (const r of records) {
    const set = by.get(r.file_id) ?? new Set<string>();
    set.add(JSON.stringify([r.method, r.segs]));
    by.set(r.file_id, set);
  }
  return new Map([...by].map(([id, set]) => [id, [...set].sort().join("\n")]));
}

export interface MovedRoutes {
  /** Ids of files outside the diff whose served methods and paths differ from the base. */
  files: string[];
  /** The `serves` records those files had at the base. */
  base: EndpointRecord[];
}

/** The diff's source files, a renamed one as the path that went and the path that came. */
export interface MovedPlan {
  added: string[];
  /** Modified and deleted paths: they had a text at the base. */
  before: string[];
  /** The file ids of both. */
  touched: Set<string>;
}

/**
 * What a comparison has to index, or null when no route can have moved: the diff changes no source file, or no file
 * outside it has an endpoint. Throws when the checkout is not `diff.head`: the base texts would be put into an index of
 * another tree, and routes that tree changed would read as moved by this diff.
 */
export function movedPlan(store: Store, paths: CodePlumbPaths, diff: ReviewDiff): MovedPlan | null {
  // Without rename detection a renamed file is a deleted one and an added one, which is what each path was.
  const listed = spawnSync(
    "git",
    ["diff", "--no-renames", "--name-status", "-z", "--end-of-options", diff.mergeBase, diff.head],
    { cwd: paths.root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: GATE_GIT_TIMEOUT_MS },
  );
  if (listed.status !== 0) throw new Error("git diff failed");
  const config = loadConfig(paths);
  const fields = listed.stdout.split("\0");
  const added: string[] = [];
  const before: string[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const p = fields[i + 1] as string;
    if (!isIndexable(p, config)) continue;
    (fields[i] === "A" ? added : before).push(p);
  }
  const touched = new Set([...added, ...before].map((p) => fileId(paths.repo, p)));
  if (touched.size === 0) return null;
  const prefix = fileId(paths.repo, "");
  const outside = store
    .effectiveAdapterNodes({ kind: "endpoint" })
    .some((n) => n.fileId.startsWith(prefix) && !touched.has(n.fileId));
  if (!outside) return null;
  if (!sameTree(paths.root, diff.head)) throw new Error("the checkout is not the head of the change");
  return { added, before, touched };
}

/**
 * The files outside the diff whose served paths differ between `head` and `base`, a store the base texts were indexed
 * into. A file with records on one side only differs. Null when the base records are over their limit.
 */
export function movedFiles(
  base: Store,
  repo: string,
  plan: MovedPlan,
  head: readonly EndpointRecord[],
): MovedRoutes | null {
  const records = servedRecords(base, repo);
  if (records === null) return null;
  const was = pathsByFile(records);
  const is = pathsByFile(head);
  const files = [...new Set([...was.keys(), ...is.keys()])]
    .filter((id) => !plan.touched.has(id) && was.get(id) !== is.get(id))
    .sort();
  const moved = new Set(files);
  return { files, base: records.filter((r) => moved.has(r.file_id)) };
}

let copyCount = 0;

/**
 * The files outside the diff whose routes are served on other paths than at the merge base. `store` is an index of
 * `diff.head` and is only read: it is copied, and the diff's files are indexed into the copy as they were at the base
 * (an added file as an empty one, so what it mounts is not there). Adapters look across files, so that also gives the
 * other files their base paths. The copy is a scratch file of the data directory, so what removes or sweeps that
 * directory takes it too. Throws when the comparison cannot be made.
 */
export async function movedRoutes(
  store: Store,
  paths: CodePlumbPaths,
  diff: ReviewDiff,
): Promise<MovedRoutes> {
  const plan = movedPlan(store, paths, diff);
  if (plan === null) return { files: [], base: [] };
  const head = servedRecords(store, paths.repo);
  if (head === null) throw new Error("too many endpoints");
  const sources = baseSources(paths.root, diff.mergeBase, plan.before);
  if (sources === null) throw new Error("cannot read the base files");
  for (const p of plan.added) sources.set(p, "");

  const file = path.join(paths.dataDir, `crossrepo-${process.pid}-base-${++copyCount}.db`);
  try {
    removeScratchFiles(file);
    store.db.prepare("VACUUM INTO ?").run(file);
    const copy = openStore(file, { overlayPath: ":memory:", repo: paths.repo });
    try {
      const index = await indexRepo(paths, {
        layer: "working",
        files: [...sources.keys()],
        sources,
        store: copy,
        runIndexers: false,
        precise: false,
        parseCacheReadOnly: true,
        noSiblings: true,
      });
      // A base file that does not parse may hold the mount: what it moved cannot be told.
      if (index.parseErrors.length > 0) throw new Error("a file does not parse at the base");
      const moved = movedFiles(copy, paths.repo, plan, head);
      if (moved === null) throw new Error("too many endpoints at the base");
      return moved;
    } finally {
      copy.close();
    }
  } finally {
    removeScratchFiles(file);
  }
}
