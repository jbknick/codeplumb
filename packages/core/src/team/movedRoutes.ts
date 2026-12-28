import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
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
import { buildEndpointRecords } from "./endpoints.js";

/**
 * Routes a change moves without touching the file that registers them: a mount prefix edited in another file changes
 * their paths (spec section 20, "Endpoint records and the cross-repo lookup"). Found by comparing the endpoint paths of
 * the index of the head with those of the same index with the diff's files as they were at the merge base.
 */

/**
 * The text each of `wanted` had at `mergeBase`, without the files the indexer would have skipped (they are not in the
 * map). Null when git cannot say: one `git show` per file of a git that does not answer would have no bound.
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
    let text = blobs.has(spec) ? blobs.get(spec) : readBlobText(root, mergeBase, p);
    if (text !== undefined && Buffer.byteLength(text) > MAX_FILE_BYTES) text = undefined;
    // A base blob the indexer would have skipped is not indexed either.
    if (text !== undefined && skipReasonOfText(p, text) === undefined) sources.set(p, text);
  }
  return sources;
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

/**
 * The files outside the diff whose routes are served on other paths than at the merge base. `store` is an index of
 * `diff.head` and is only read: it is copied, and the diff's files are indexed into the copy as they were at the base
 * (an added file as an empty one, so what it mounts is not there). Adapters look across files, so that also gives the
 * other files their base paths. Nothing is done when the diff changes no source file or no other file serves a route.
 * Throws when the comparison cannot be made.
 */
export async function movedRoutes(
  store: Store,
  paths: CodePlumbPaths,
  diff: ReviewDiff,
): Promise<MovedRoutes> {
  const none: MovedRoutes = { files: [], base: [] };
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
  const head = servedRecords(store, paths.repo);
  if (head === null) throw new Error("too many endpoints");
  if (touched.size === 0 || head.every((r) => touched.has(r.file_id))) return none;
  const sources = baseSources(paths.root, diff.mergeBase, before);
  if (sources === null) throw new Error("cannot read the base files");
  for (const p of added) sources.set(p, "");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-routes-base-"));
  try {
    const file = path.join(dir, "base.db");
    store.db.prepare("VACUUM INTO ?").run(file);
    const copy = openStore(file, { overlayPath: ":memory:", repo: paths.repo });
    try {
      await indexRepo(paths, {
        layer: "working",
        files: [...sources.keys()],
        sources,
        store: copy,
        runIndexers: false,
        precise: false,
        parseCacheReadOnly: true,
        noSiblings: true,
      });
      const base = servedRecords(copy, paths.repo);
      if (base === null) throw new Error("too many endpoints at the base");
      const was = pathsByFile(base);
      const files = [...pathsByFile(head)]
        .filter(([id, served]) => !touched.has(id) && was.get(id) !== served)
        .map(([id]) => id)
        .sort();
      const moved = new Set(files);
      return { files, base: base.filter((r) => moved.has(r.file_id)) };
    } finally {
      copy.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
