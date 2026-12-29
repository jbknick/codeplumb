import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  type ChangeSet,
  ChangeSetSchema,
  changeSetIdForBranch,
  changeSetIdForPr,
  changeSetIdForSession,
  type EndpointRecord,
  type MainSnapshot,
  MainSnapshotSchema,
  mainSnapshotRecords,
  type PartRecord,
  changeSetRecords as protocolChangeSetRecords,
  type RadiusEntry,
  type UploadCollisions,
} from "@codeplumb/protocol";
import { defaultConfig, loadConfig } from "../config/index.js";
import { contentKey, FUNCTION_LIKE_KINDS } from "../describe/factsheet.js";
import { rebuildSimilarEdges } from "../dup/index.js";
import { healthDeltaOfStore, healthOfCheckout } from "../health/index.js";
import { fileId as makeFileId, parseId, parseWorkspaceId, workspaceId } from "../ids.js";
import { type IndexResult, indexRepo } from "../indexer.js";
import { type CodePlumbPaths, ensureDataDir } from "../paths/index.js";
import {
  type ChangeConsumers,
  type Consumer,
  REACHABLE_FIRST_HOP,
  REACHABLE_NODE_CAP,
} from "../review/consumers.js";
import { type ReviewDiff, reviewDiff, reviewWorkingTree } from "../review/diff.js";
import { computeImpact } from "../review/impact.js";
import { loadRules } from "../rules/load.js";
import { existingUses } from "../rules/stats.js";
import { existingScipFiles } from "../scip/index.js";
import { openStore, type Store } from "../store/index.js";
import { hasHiddenText } from "../text/untrusted.js";
import type { SymbolKind } from "../types.js";
import { branchStartedAt, branchTip, mergeBase } from "./branches.js";
import { buildEndpointRecords, type EndpointDrops } from "./endpoints.js";
import { type MovedRoutes, movedRoutes } from "./movedRoutes.js";
import { buildRuleUseRecords, noRuleUseDrops, type RuleUseDrops } from "./ruleUses.js";

/**
 * The two payloads a team upload sends: the graph of `main` and one pull request's changed nodes with their blast
 * radius (spec section 20). Both are pure functions of the index: names, paths, line ranges, edges and hashes. Nothing
 * here reads a file's text, and nothing carries a function body, a signature, file contents or a fact sheet: every
 * field is picked by name from the store rows, and the protocol schemas are strict, so a field added by mistake fails
 * the parse. Nothing in this file sends a request.
 */

/** Wire cut for hops 1 to 3 and for hop 4 and over (spec section 20, "Radius"). */
export const RADIUS_NEAR_CAP = 500;
export const RADIUS_REACHABLE_CAP = REACHABLE_NODE_CAP;
/** Wire cut for a change set's `nodes`. */
export const NODES_CAP = 5000;

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const byId = <T extends { id: string }>(a: T, b: T): number => cmp(a.id, b.id);
const FUNCTION_LIKE = new Set<SymbolKind>(FUNCTION_LIKE_KINDS);

function parseOrThrow<T>(
  what: string,
  schema: {
    safeParse(
      v: unknown,
    ):
      | { success: true; data: T }
      | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } };
  },
  value: unknown,
): T {
  const r = schema.safeParse(value);
  if (r.success) return r.data;
  const issue = r.error.issues[0];
  throw new Error(
    `${what} does not match the protocol schema at ${issue?.path.map(String).join(".") || "(root)"}: ${issue?.message ?? "invalid"}`,
  );
}

function headSha(paths: CodePlumbPaths): string {
  const r = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: paths.root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  const sha = r.status === 0 ? r.stdout.trim() : "";
  if (sha === "") throw new Error("cannot read HEAD of the checkout (git rev-parse HEAD failed)");
  return sha;
}

/** True for an id of this repo (`file:`, `sym:` and the adapter kinds carry the repo right after the prefix). */
export function inRepo(id: string, repo: string): boolean {
  const ws = parseWorkspaceId(id);
  if (ws !== undefined) return ws.repo === repo;
  return parseId(id)?.repo === repo;
}

/**
 * The graph of `main` as the index holds it, as a `MainSnapshot`: workspaces, files, symbols, edges and adapter nodes
 * of `paths.repo`, each array sorted by id (edges by `from`, `to`, `kind`). A symbol has no `shape_hash` and no
 * signature; `content_key` is set for function-like kinds only. Byte-stable for one index. With `opts.health` the
 * snapshot also carries `health`, what `codeplumb health --json` prints for this index (only for a server that
 * `supports` the key `health`).
 */
export function buildMainSnapshot(
  store: Store,
  paths: CodePlumbPaths,
  opts: { health?: boolean } = {},
): MainSnapshot {
  return buildMainSnapshotChecked(store, paths, opts).snapshot;
}

const TEMP_PREFIX = "codeplumb-upload-head-";
const STALE_MS = 60 * 60 * 1000;
const GIT_TIMEOUT_MS = 120_000;

function gitIn(cwd: string, args: string[], env?: NodeJS.ProcessEnv, timeoutMs?: number) {
  return spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }),
    ...(env === undefined ? {} : { env }),
  });
}

/** Why a `gitIn` call failed: its stderr, or that it timed out or could not start (never empty). */
function gitFailure(r: ReturnType<typeof gitIn>, what: string, timeoutMs: number): string {
  const err = r.stderr?.trim();
  if (err) return err;
  if (r.error !== undefined && (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT")
    return `git ${what} timed out after ${timeoutMs / 1000} s`;
  return r.error?.message || `git ${what} failed`;
}

/** The realpath of `p`, or `p` when it is gone. */
function real(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

const ADD_ATTEMPTS = 3;

/**
 * Removes the registration and directory of one worktree of ours, also when the directory is gone or the entry is still
 * locked. Tried again because git reads every entry of the repository first, and fails on one that another run is
 * creating or removing at that moment.
 */
function removeWorktree(root: string, dir: string): void {
  for (let i = 0; i < ADD_ATTEMPTS; i++) {
    const r = gitIn(root, ["worktree", "remove", "--force", "--force", dir]);
    if (r.status === 0 || r.stderr?.includes("is not a working tree")) return;
  }
}

/**
 * A detached worktree of `commit` at `dir`, a directory inside a temp dir of this run; git hooks off, no smudge or
 * process filter run. Git names the entry under `.git/worktrees` after the last part of the path it adds, and runs
 * that share a name delete each other's files (`Could not write new index file`). So the worktree is added under a
 * name no other run has and then moved to `dir`, whose own name the index can read (a root workspace with no package
 * name is called after it). A failed attempt is tried again (see `removeWorktree`), a timed-out one is not.
 */
function addWorktree(
  root: string,
  dir: string,
  commit: string,
  timeoutMs?: number,
): ReturnType<typeof gitIn> {
  const staged = `${dir}-${path.basename(path.dirname(dir)).slice(TEMP_PREFIX.length)}`;
  const filters = filterNames(root).flatMap((n) => [
    "-c",
    `filter.${n}.smudge=`,
    "-c",
    `filter.${n}.process=`,
    "-c",
    `filter.${n}.required=false`,
  ]);
  const env = { ...process.env, GIT_LFS_SKIP_SMUDGE: "1" };
  for (let attempt = 1; ; attempt++) {
    let r = gitIn(
      root,
      [...filters, "worktree", "add", "--detach", "--quiet", staged, commit],
      env,
      timeoutMs,
    );
    if (r.status === 0) r = gitIn(root, ["worktree", "move", staged, dir], undefined, timeoutMs);
    if (r.status === 0) return r;
    removeWorktree(root, staged);
    fs.rmSync(staged, { recursive: true, force: true });
    if (r.error !== undefined || attempt === ADD_ATTEMPTS) return r;
  }
}

/**
 * Removes what an earlier main upload left behind when it was killed: the worktrees registered in the repo that sit
 * under the temp dir with the upload prefix and are gone or older than an hour, then the temp dirs with that prefix
 * older than an hour. A younger one belongs to an upload that may still be running and is left alone. The repository is
 * never pruned as a whole: a prune can delete the entry another run is creating.
 */
export function sweepUploadLeftovers(repoRoot: string, now: number = Date.now()): void {
  const tmp = os.tmpdir();
  const prefixes = [path.join(tmp, TEMP_PREFIX), path.join(real(tmp), TEMP_PREFIX)];
  const age = (p: string): number | undefined => {
    try {
      return now - fs.statSync(p).mtimeMs;
    } catch {
      return undefined;
    }
  };
  const listed = gitIn(repoRoot, ["worktree", "list", "--porcelain"]);
  if (listed.status === 0) {
    for (const line of listed.stdout.split("\n")) {
      if (!line.startsWith("worktree ")) continue;
      const dir = line.slice("worktree ".length);
      const prefix = prefixes.find((pre) => dir.startsWith(pre));
      if (prefix === undefined) continue;
      let dead = (age(dir) ?? Number.POSITIVE_INFINITY) > STALE_MS;
      // A directory that is gone inside a young temp dir of a run is that run moving its worktree into place.
      const run = dir.slice(0, prefix.length) + (dir.slice(prefix.length).split(/[\\/]/)[0] ?? "");
      if (dead && age(dir) === undefined && run !== dir)
        dead = (age(run) ?? Number.POSITIVE_INFINITY) > STALE_MS;
      if (dead) {
        removeWorktree(repoRoot, dir);
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  }
  let names: string[] = [];
  try {
    names = fs.readdirSync(tmp).filter((n) => n.startsWith(TEMP_PREFIX));
  } catch {
    // an unreadable temp dir has nothing to sweep
  }
  for (const n of names) {
    const dir = path.join(tmp, n);
    try {
      if (now - fs.statSync(dir).mtimeMs > STALE_MS) fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // gone already
    }
  }
}

/** Names of the git filters set in the configuration of `root` (git-lfs, or any other clean and smudge pair). */
function filterNames(root: string): string[] {
  const r = gitIn(root, ["config", "--get-regexp", "^filter\\..+\\.(smudge|process|clean|required)$"]);
  const names = new Set<string>();
  if (r.status === 0) {
    for (const line of r.stdout.split("\n")) {
      const key = line.split(" ")[0] ?? "";
      const m = /^filter\.(.+)\.[^.]+$/.exec(key);
      if (m?.[1] !== undefined) names.add(m[1]);
    }
  }
  names.add("lfs");
  return [...names].sort();
}

/**
 * The main snapshot of the commit `HEAD` names, whatever the working tree looks like. The user's own store is never
 * read: its main layer can hold the working tree (a first or full index reads the files on disk, and an incremental
 * heal re-indexes dirty importers into main), and its workspaces have no layer. Instead `HEAD` of every repo of the
 * workspace is checked out detached into a temporary directory (git hooks off, no smudge or process filter run),
 * indexed there into a temporary store with the others as siblings, and the snapshot is built from that store with
 * the temporary checkout's `HEAD` as `sha`, so the body holds exactly the graph of that commit and a sibling's dirty
 * tree cannot reach its edges. The temporary directory and the worktrees are removed whether the build succeeds, fails
 * or is interrupted by SIGINT or SIGTERM; leftovers of a killed earlier upload are swept first. The config of the data
 * dir is copied over, so the same files are indexed as in the user's own index; `precise.scip` is read from the user's
 * checkout and its edges kept only between nodes of this index.
 */
export async function buildMainSnapshotOfHead(
  paths: CodePlumbPaths,
  opts: { health?: boolean; ruleUses?: boolean } = {},
): Promise<MainSnapshotBuilt> {
  return withHeadStore(paths, opts, (store, tmpPaths) => buildMainSnapshotChecked(store, tmpPaths, opts));
}

/**
 * A branch or pull request change set built from committed content only. The diff reads the blobs of the two commits;
 * the blast radius reads a graph, and the user's own store can hold the working tree (an untracked file, an edit), so
 * the graph is the fresh index of `HEAD` that `buildMainSnapshotOfHead` uses, never the user's store. A checkout with
 * uncommitted work gives the same change set as a clean one.
 */
export async function buildChangeSetOfHead(
  paths: CodePlumbPaths,
  input: ChangeSetInput | BranchChangeSetInput,
  /** Cut sizes; a test lowers them. The wire values are the defaults. */
  caps: { nodes?: number; near?: number; reachable?: number } = {},
): Promise<BuiltChangeSet> {
  // The pull request's health delta reads the duplicate links of the index, so they are built, as for a main upload.
  return withHeadStore(paths, { health: input.source !== "branch" }, (store, tmpPaths) =>
    buildChangeSet(store, tmpPaths, input, caps),
  );
}

/**
 * Runs `use` on a store built from a fresh index of `HEAD` of every repo of the workspace, checked out detached in a
 * temporary directory, and removes the checkouts afterward (also on SIGINT and SIGTERM). `tmpPaths` is `paths` moved to
 * the temporary checkout; it shares the repository's objects and refs, so git reads of commits and branches agree.
 */
export async function withHeadStore<T>(
  paths: CodePlumbPaths,
  opts: { health?: boolean },
  use: (store: Store, tmpPaths: CodePlumbPaths, index: IndexResult) => T | Promise<T>,
): Promise<T> {
  headSha(paths); // a clear error when there is no commit
  for (const root of new Set([paths.root, ...paths.workspace.repos.map((r) => r.root)])) {
    sweepUploadLeftovers(root);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), TEMP_PREFIX));
  const added: { root: string; dir: string }[] = [];
  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    for (const w of added) removeWorktree(w.root, w.dir);
    fs.rmSync(tmp, { recursive: true, force: true });
  };
  const onSignal = (signal: NodeJS.Signals): void => {
    cleanup();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    process.kill(process.pid, signal);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    // One detached worktree of HEAD per repo of the workspace; a sibling with no commit is left out.
    const repos = paths.workspace.repos.some((r) => r.name === paths.repo)
      ? paths.workspace.repos
      : [...paths.workspace.repos, { name: paths.repo, root: paths.root }];
    const mapped: { name: string; root: string }[] = [];
    let own: string | undefined;
    for (const [i, r] of repos.entries()) {
      const mine = r.name === paths.repo;
      if (!mine && gitIn(r.root, ["rev-parse", "--verify", "--quiet", "HEAD"]).status !== 0) continue;
      const dir = path.join(tmp, `repo${i}`);
      const add = addWorktree(r.root, dir, "HEAD");
      if (add.status !== 0) {
        if (mine) throw new Error(`cannot check out HEAD to build the index: ${add.stderr.trim()}`);
        continue;
      }
      added.push({ root: r.root, dir });
      const root = fs.realpathSync(dir);
      mapped.push({ name: r.name, root });
      if (mine) own = root;
    }
    if (own === undefined) throw new Error("cannot check out HEAD to build the index");
    const dataDir = path.join(tmp, "data");
    const tmpPaths: CodePlumbPaths = {
      ...paths,
      root: own,
      workspace: { file: paths.workspace.file, repos: mapped },
      dataDir,
      dbPath: path.join(dataDir, "codeplumb.db"),
      overlayPath: path.join(dataDir, "overlay.db"),
      configPath: path.join(dataDir, "config.json"),
      catalogDir: path.join(dataDir, "catalog"),
      logsDir: path.join(dataDir, "logs"),
    };
    ensureDataDir(tmpPaths);
    if (fs.existsSync(paths.configPath)) fs.copyFileSync(paths.configPath, tmpPaths.configPath);
    // Precise mode: use configured `precise.scip` files, or reuse any SCIP indexes already built in the user's
    // data directory so the uploaded snapshot and health metrics match the local index without spawning an indexer.
    // The temp checkout is fresh, so file times say nothing about the SCIP files.
    const cfg = loadConfig(tmpPaths);
    const precise = cfg.precise?.scip;
    const scip =
      precise !== undefined
        ? [precise].flat().map((f) => path.resolve(paths.root, f))
        : cfg.precise?.mode !== "off" && process.env.CODEPLUMB_PRECISE !== "off"
          ? existingScipFiles(paths.dataDir, paths.repo)
          : [];
    const index = await indexRepo(tmpPaths, {
      layer: "main",
      runIndexers: false,
      scipIgnoreMtime: true,
      ...(scip.length === 0 ? {} : { scip }),
    });
    const store = openStore(tmpPaths.dbPath, { overlayPath: tmpPaths.overlayPath, repo: tmpPaths.repo });
    try {
      // A fresh index has no `similar_to` edges, and the health numbers count the stored exact and near links. Build
      // those two tiers, as a heal does for a developer's index; they need no model, vectors or descriptions. The edges
      // are not part of the snapshot (`buildMainSnapshotChecked` leaves `similar_to` out), only of the health.
      if (opts.health === true) {
        await rebuildSimilarEdges(store, {
          tiers: ["exact", "near"],
          repo: tmpPaths.repo,
          // The built-in duplicate settings, never this machine's config files: the same commit gives the same
          // health numbers on a developer's machine and in CI.
          config: defaultConfig(),
        });
      }
      return await use(store, tmpPaths, index);
    } finally {
      store.close();
    }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    cleanup();
  }
}

/** At most 200 UTF-16 units (the schema counts those), never splitting a surrogate pair. */
function cutLabel(s: string, max = 200): string {
  let out = "";
  for (const ch of s) {
    if (out.length + ch.length > max) break;
    out += ch;
  }
  return out;
}

/**
 * True when `s` holds a line break or another control character (C0, DEL, C1, line and paragraph separators) or an
 * invisible format character (zero-width, bidi, tag characters, private use, a lone surrogate).
 */
function hasControl(s: string): boolean {
  return hasHiddenText(s);
}

/** A main snapshot with what was left out of it: the warnings, the endpoint records and the rule-use records. */
export interface MainSnapshotBuilt {
  snapshot: MainSnapshot;
  warnings: string[];
  endpointDrops: EndpointDrops;
  /** The forbid rules left out of the rule-use records, by reason (the dry run prints them). */
  ruleUseDrops: RuleUseDrops;
}

/**
 * `buildMainSnapshot` with the warnings a command prints to stderr. An adapter label with a line break or another
 * control character is never rewritten: it is sent empty and counted, so a multi-line label cannot reach the wire.
 */
export function buildMainSnapshotChecked(
  store: Store,
  paths: CodePlumbPaths,
  opts: { health?: boolean; ruleUses?: boolean } = {},
): MainSnapshotBuilt {
  const warnings: string[] = [];
  const repo = paths.repo;
  const rootWorkspace = workspaceId(repo, ".");
  const workspaces = store
    .listWorkspaces()
    .filter((w) => inRepo(w.id, repo))
    .map((w) => ({ id: w.id, name: w.name, path: w.dir }))
    .sort(byId);
  const files = store.mainFiles().filter((f) => inRepo(f.id, repo));
  const filePath = new Map(files.map((f) => [f.id, f.path]));
  const fileWorkspace = new Map(files.map((f) => [f.id, f.workspaceId ?? rootWorkspace]));
  const symbols = store
    .mainSymbols()
    .filter((s) => fileWorkspace.has(s.fileId))
    .map((s) => ({
      id: s.id,
      name: s.name,
      kind: s.kind,
      lang: s.lang,
      path: filePath.get(s.fileId) as string,
      workspace: fileWorkspace.get(s.fileId) as string,
      line_start: s.startLine,
      line_end: s.endLine,
      exact_hash: s.exactHash,
      renamed_hash: s.renamedHash === undefined || s.renamedHash === "" ? null : s.renamedHash,
      content_key: FUNCTION_LIKE.has(s.kind) ? contentKey(s.exactHash) : null,
    }))
    .sort(byId);
  // An edge belongs to the repo of its source. Its target may be another repo's node or an external package (`ext:react`).
  const ownEdges = store.mainEdges().filter((e) => e.kind !== "similar_to" && inRepo(e.src, repo));
  const edges = ownEdges
    .map((e) => ({ from: e.src, to: e.dst, kind: e.kind }))
    .sort((a, b) => cmp(a.from, b.from) || cmp(a.to, b.to) || cmp(a.kind, b.kind));
  let heldBack = 0;
  const ownNodes = store.mainAdapterNodes().filter((n) => inRepo(n.id, repo));
  const adapterNodes = ownNodes
    .map((n) => {
      // The control check runs on the raw label: trimming first would drop a leading or trailing line break unseen.
      const bad = hasControl(n.label);
      if (bad) heldBack += 1;
      return { n, label: bad ? "" : cutLabel(n.label.trim()) };
    })
    .map(({ n, label }) => ({
      id: n.id,
      kind: n.kind,
      workspace: n.ws ?? rootWorkspace,
      label,
      file_id: n.fileId === "" ? null : n.fileId,
    }))
    .sort(byId);
  if (heldBack > 0) {
    warnings.push(`adapter nodes: ${heldBack} label(s) with a line break or control character sent empty`);
  }
  // What the repository serves and requests: sent only to a server that supports it (the sender drops the records).
  const found = buildEndpointRecords(ownNodes, ownEdges, { name: "endpoint_records" });
  if (found.warning !== undefined) warnings.push(found.warning);
  // The built-in settings, never this machine's `exclude`: the same commit gives the same numbers everywhere.
  // How many uses each forbid rule still has in this commit: read only when asked for (`team.upload.counts`) and
  // the checkout has a forbid rule; sent only to a server that supports it (the sender drops the records).
  const forbid = opts.ruleUses === true ? loadRules(paths.root).rules.forbid : [];
  const ruleUses =
    forbid.length === 0
      ? { records: [], drops: noRuleUseDrops() }
      : buildRuleUseRecords(existingUses(paths.root, forbid, defaultConfig()));
  const snapshot = parseOrThrow("main snapshot", MainSnapshotSchema, {
    repo,
    sha: headSha(paths),
    workspaces,
    files: files
      .map((f) => ({ id: f.id, path: f.path, workspace: fileWorkspace.get(f.id) as string, lang: f.lang }))
      .sort(byId),
    symbols,
    edges,
    adapter_nodes: adapterNodes,
    ...(found.records.length > 0 ? { endpoints: found.records } : {}),
    ...(ruleUses.records.length > 0 ? { rule_uses: ruleUses.records } : {}),
    ...(opts.health === true ? { health: healthOfCheckout(store, paths.root, { shared: true }) } : {}),
  });
  return { snapshot, warnings, endpointDrops: found.drops, ruleUseDrops: ruleUses.drops };
}

/**
 * The wire cut: at most 500 entries for hops 1 to 3 and 2,500 for hop 4 and over (the first ones in hop, id order).
 * `reachable_total` is the number of hop-4-and-over ids before the cut, set only when it is more than what is sent.
 * `warning` is `radius: sent <sent> of <known>` when entries are missing, whether the wire or the engine cut them.
 */
export function cutRadius(
  r: Radius,
  nearCap = RADIUS_NEAR_CAP,
  reachableCap = RADIUS_REACHABLE_CAP,
): { radius: RadiusEntry[]; reachable_total?: number; warning?: string } {
  const near = r.merged.filter((e) => e.hop < REACHABLE_FIRST_HOP).slice(0, nearCap);
  const farAll = r.merged.filter((e) => e.hop >= REACHABLE_FIRST_HOP);
  const far = farAll.slice(0, reachableCap);
  const radius = [...near, ...far];
  const known = r.merged.length + r.unlisted;
  return {
    radius,
    ...(farAll.length > far.length ? { reachable_total: farAll.length } : {}),
    ...(radius.length < known ? { warning: `radius: sent ${radius.length} of ${known}` } : {}),
  };
}

/** The first `cap` ids (sorted), with `nodes_total` and a warning only when something was cut. */
export function cutNodes(
  sorted: readonly string[],
  cap = NODES_CAP,
): { nodes: string[]; nodes_total?: number; warning?: string } {
  if (sorted.length <= cap) return { nodes: [...sorted] };
  return {
    nodes: sorted.slice(0, cap),
    nodes_total: sorted.length,
    warning: `nodes: sent ${cap} of ${sorted.length}`,
  };
}

export interface ChangeSetInput {
  /** A pull request; leave it out or give `pr`. A pushed branch is a `BranchChangeSetInput`. */
  source?: "pr";
  /** The pull request's base and head, as git refs (`reviewDiff` takes the merge base). */
  base: string;
  head: string;
  /** The pull request number. */
  pr: number;
  /** The author's GitHub login. */
  owner: string;
  /** The pull request's head branch. */
  head_ref: string;
  /** The pull request's base branch. */
  base_branch: string;
  title?: string;
  /** The pull request's creation time (ISO); defaults to `now`. */
  created_at?: string;
  /** An ISO time; defaults to the current time in UTC. */
  now?: string;
}

/** A pushed branch with no pull request: its name, the branch it left, and who pushed it. */
export interface BranchChangeSetInput {
  source: "branch";
  /** The branch name; the local branch, else `origin/<name>`, is its tip. */
  ref: string;
  /** The default branch name; the diff starts at the merge base with it. */
  base_branch: string;
  /** The pusher's GitHub login. */
  owner: string;
  /** An ISO time for `updated_at`; defaults to the current time in UTC. */
  now?: string;
}

/**
 * What an agent session has changed so far: the working tree against the merge base with the default branch. The id,
 * `ref` and `created_at` are the session's (`sessionId` is 12 lowercase hex characters); `head_ref` is the current
 * branch name, or an empty string on a detached `HEAD`.
 */
export interface SessionChangeSetInput {
  source: "session";
  /** 12 lowercase hex characters, drawn from random bytes when the MCP server started. */
  sessionId: string;
  /** The default branch name; the diff starts at the merge base with it. */
  base_branch: string;
  /** The signed-in user's GitHub login. */
  owner: string;
  /** The current branch, or "" when `HEAD` is detached. */
  head_ref: string;
  /** When the session began (ISO). */
  created_at: string;
  /** An ISO time for `updated_at`; defaults to the current time in UTC. */
  now?: string;
}

export interface BuiltChangeSet {
  changeSet: ChangeSet;
  /** Lines for stderr, one per cut that hid something (`radius: sent <sent> of <known>`, `nodes: sent 5000 of <n>`). */
  warnings: string[];
  /** The endpoint records left out of the change set, by reason (the dry run prints the count). */
  endpointDrops: EndpointDrops;
  /**
   * The parsed diff, in memory only: `buildChangeSet` already computes it. The upload path ignores it and nothing
   * of it is sent.
   */
  diff: ReviewDiff;
  /** In memory only: the base `serves` records of the files outside the diff whose routes moved (`movedRoutes`). */
  movedBase: EndpointRecord[];
}

const tierOf = (hop: number): RadiusEntry["tier"] =>
  hop >= REACHABLE_FIRST_HOP ? "reachable" : hop >= 2 ? "potential" : "direct";

export interface Radius {
  merged: RadiusEntry[];
  /** Entries the engine knew about but did not list, summed over changes and tiers (an upper bound). */
  unlisted: number;
}

/**
 * The radius before the wire cut: every list of every change's consumers (`direct`, `potential`, `reachable` and every
 * hub's `members`) merged by id at the lowest hop, sorted by hop then id. An id that appears only in hub members has
 * `via_hub` true; the hub node itself is one ordinary entry, added at `hop - 1` (at least 1) when no list holds it.
 */
export function mergeRadius(consumers: readonly ChangeConsumers[]): Radius {
  const hops = new Map<string, number>();
  const ordinary = new Set<string>();
  const lower = (id: string, hop: number): void => {
    const known = hops.get(id);
    if (known === undefined || hop < known) hops.set(id, hop);
  };
  let unlisted = 0;
  for (const c of consumers) {
    for (const list of [c.direct, c.potential, c.reachable]) {
      for (const e of list as Consumer[]) {
        ordinary.add(e.id);
        lower(e.id, e.hop);
      }
    }
    unlisted += Math.max(0, c.directTotal - c.direct.length);
    // `potentialTotal` and `reachableTotal` count the consumers a hub stands for; the lists leave them out and the
    // hub's `members` hold at most MAX_CONSUMERS of them. Count the two gaps apart so nothing is counted twice.
    for (const [total, listed, near] of [
      [c.potentialTotal, c.potential.length, true],
      [c.reachableTotal, c.reachable.length, false],
    ] as const) {
      const hubs = c.hubs.filter((h) => h.hop < REACHABLE_FIRST_HOP === near);
      const stood = hubs.reduce((n, h) => n + h.consumersTotal, 0);
      unlisted += Math.max(0, total - listed - stood);
      for (const h of hubs) unlisted += Math.max(0, h.consumersTotal - h.members.length);
    }
  }
  const members = new Set<string>();
  for (const c of consumers) {
    for (const h of c.hubs) {
      for (const m of h.members) {
        members.add(m.id);
        lower(m.id, m.hop);
      }
    }
  }
  for (const c of consumers) {
    for (const h of c.hubs) {
      ordinary.add(h.hub);
      lower(h.hub, Math.max(1, h.hop - 1));
    }
  }
  const merged = [...hops.entries()]
    .map(([id, hop]) => ({ id, hop, tier: tierOf(hop), via_hub: members.has(id) && !ordinary.has(id) }))
    .sort((a, b) => a.hop - b.hop || cmp(a.id, b.id));
  return { merged, unlisted };
}

/**
 * One change set: the changed symbol and file ids (`nodes`) and their blast radius (`radius`), from `reviewDiff` and
 * the review engine's consumers. For a pull request `source` is `pr` and `state` `in_review`; for a pushed branch
 * (`source: "branch"`) `source` is `branch`, `state` `in_progress`, and there is no `pr` and no `title`; for an agent
 * session (`source: "session"`) it is the same, built from the working tree (staged, unstaged and untracked files)
 * against the merge base with the default branch, with the session's id. `links` is empty. Cuts the radius to 500 entries for hops 1 to 3 and 2,500 for hop 4 and over, and `nodes` to 5,000 ids; each cut
 * sets its `*_total` field and adds a warning line. Throws when `head_ref` or `base_branch` is missing, or when a
 * branch is unknown or has no merge base with its base branch.
 */
export async function buildChangeSet(
  store: Store,
  paths: CodePlumbPaths,
  input: ChangeSetInput | BranchChangeSetInput | SessionChangeSetInput,
  /**
   * Cut sizes; a test lowers them. The wire values are the defaults. `moved: false` leaves out the routes moved from
   * another file, for a caller that looks for them where it can be stopped.
   */
  caps: { nodes?: number; near?: number; reachable?: number; moved?: false } = {},
): Promise<BuiltChangeSet> {
  if (typeof input.base_branch !== "string" || input.base_branch === "") {
    throw new Error("buildChangeSet: base_branch is required");
  }
  let range: { base: string; head: string };
  let identity: {
    id: string;
    source: "pr" | "branch" | "session";
    state: "in_review" | "in_progress";
    ref: string;
    head_ref: string;
    created_at?: string;
    extra: { title?: string; pr?: number };
  };
  if (input.source === "session") {
    const base = mergeBase(paths.root, input.base_branch, "HEAD");
    if (base === null) throw new Error(`no merge base with ${input.base_branch}`);
    range = { base, head: "HEAD" };
    identity = {
      id: changeSetIdForSession(paths.repo, input.sessionId),
      source: "session",
      state: "in_progress",
      ref: input.sessionId,
      head_ref: input.head_ref,
      created_at: input.created_at,
      extra: {},
    };
  } else if (input.source === "branch") {
    const tip = branchTip(paths.root, input.ref);
    if (tip === undefined) throw new Error(`unknown branch: ${input.ref}`);
    const base = mergeBase(paths.root, input.base_branch, tip);
    if (base === null) throw new Error(`no merge base with ${input.base_branch}`);
    range = { base, head: tip };
    identity = {
      id: changeSetIdForBranch(paths.repo, input.ref),
      source: "branch",
      state: "in_progress",
      ref: input.ref,
      head_ref: input.ref,
      created_at: branchStartedAt(paths.root, base, tip),
      extra: {},
    };
  } else {
    if (typeof input.head_ref !== "string") {
      throw new Error("buildChangeSet: head_ref (the pull request's head branch) is required");
    }
    range = { base: input.base, head: input.head };
    identity = {
      id: changeSetIdForPr(paths.repo, input.pr),
      source: "pr",
      state: "in_review",
      ref: `#${input.pr}`,
      head_ref: input.head_ref,
      ...(input.created_at !== undefined ? { created_at: input.created_at } : {}),
      extra: { ...(input.title !== undefined ? { title: input.title } : {}), pr: input.pr },
    };
  }
  const diff =
    input.source === "session"
      ? await reviewWorkingTree(paths, range.base)
      : await reviewDiff(paths, range.base, range.head);
  // The diff reads the working tree with blocking git calls and the impact walks the graph: when this runs on a timer
  // in the MCP server, let a waiting tool reply go out between the two.
  if (input.source === "session") await new Promise<void>((resolve) => setImmediate(resolve));
  const impact = computeImpact(store, diff.changes, { files: diff.files.map((f) => f.path) });
  const warnings: string[] = [];

  const allNodes = [
    ...new Set([...diff.changes.map((c) => c.id), ...diff.files.map((f) => makeFileId(paths.repo, f.path))]),
  ].sort(cmp);
  const nodeCut = cutNodes(allNodes, caps.nodes);
  if (nodeCut.warning !== undefined) warnings.push(nodeCut.warning);

  const { merged, unlisted } = mergeRadius(impact.consumers);
  const cut = cutRadius({ merged, unlisted }, caps.near, caps.reachable);
  if (cut.warning !== undefined) warnings.push(cut.warning);

  // The endpoints and requests of the files the change touches, so a server can compare them with the rows of `main`,
  // and of the files whose routes it moves from elsewhere (a mount prefix). Not for a session: it is built on a timer
  // from the user's own index.
  const touched = diff.files.map((f) => makeFileId(paths.repo, f.path));
  let moved: MovedRoutes = { files: [], base: [] };
  if (input.source !== "session" && caps.moved !== false) {
    try {
      moved = await movedRoutes(store, paths, diff);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      warnings.push(`routes moved from another file were not looked for: ${why}`);
    }
  }
  const endpointsOf = (ids: string[]) =>
    buildEndpointRecords(
      store.effectiveAdapterNodesOfFiles(ids),
      store.effectiveEdgesOfFiles(ids).filter((e) => inRepo(e.src, paths.repo)),
      { name: "endpoint_records_change_set" },
    );
  let found = endpointsOf([...touched, ...moved.files]);
  // Over the limit no record is sent: keep those of the touched files rather than lose all of them.
  if (found.warning !== undefined && moved.files.length > 0) {
    warnings.push(`routes moved from another file were left out: over the endpoint record limit`);
    moved = { files: [], base: [] };
    found = endpointsOf(touched);
  }
  if (found.warning !== undefined) warnings.push(found.warning);

  const now = input.now ?? new Date().toISOString();
  // Only a pull request carries a health delta; the caller drops it for a server that does not `support` `health`.
  const healthDelta = identity.source === "pr" ? healthDeltaOfStore(store, diff, impact) : undefined;
  const changeSet = parseOrThrow("change set", ChangeSetSchema, {
    id: identity.id,
    repo: paths.repo,
    source: identity.source,
    state: identity.state,
    ref: identity.ref,
    head_ref: identity.head_ref,
    base_branch: input.base_branch,
    nodes: nodeCut.nodes,
    ...(nodeCut.nodes_total !== undefined ? { nodes_total: nodeCut.nodes_total } : {}),
    radius: cut.radius,
    ...(cut.reachable_total !== undefined ? { reachable_total: cut.reachable_total } : {}),
    estimated: false,
    owner: input.owner,
    ...identity.extra,
    head_sha: revParse(paths, range.head),
    created_at: identity.created_at ?? now,
    updated_at: now,
    links: [],
    ...(found.records.length > 0 ? { endpoints: found.records } : {}),
    ...(healthDelta === undefined ? {} : { health_delta: healthDelta }),
  });
  return { changeSet, warnings, endpointDrops: found.drops, diff, movedBase: moved.base };
}

function revParse(paths: CodePlumbPaths, ref: string): string {
  const r = spawnSync("git", ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`], {
    cwd: paths.root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  const sha = r.status === 0 ? r.stdout.trim() : "";
  if (sha === "") throw new Error(`unknown git ref: ${ref}`);
  return sha;
}

/** The NDJSON records of a main snapshot in the protocol's fixed order. */
export function snapshotRecords(snapshot: MainSnapshot): PartRecord[] {
  return mainSnapshotRecords(snapshot);
}

/**
 * The NDJSON records of a change set: the `c` record, the sorted nodes, the radius sorted by hop then id, and, when
 * the caller passes the collisions of a server that supports them, `collisions_total` on the `c` record and a `k`
 * record per collision after the radius. Without `collisions` nothing changes.
 */
export function changeSetRecords(changeSet: ChangeSet, collisions?: UploadCollisions): PartRecord[] {
  return protocolChangeSetRecords(changeSet, collisions);
}

/**
 * What a dry run summarizes: the gzipped parts of a main snapshot or change set, the body of a close request, or the
 * bodies of the description requests, exactly as the real upload would send them.
 */
export type DryRunPayload =
  | { kind: "main" | "change_set"; parts: readonly Uint8Array[] }
  | { kind: "close"; body: string }
  | { kind: "descriptions"; bodies: readonly string[] };

export interface PayloadSummary {
  kind: DryRunPayload["kind"];
  /** Text bytes: the decompressed parts (each record and its newline), or the request bodies. */
  bytes: number;
  /** Gzip bytes: the sum over the parts, or over each request body gzipped on its own. */
  gzip_bytes: number;
  parts: number;
  fields: Record<string, { count: number; bytes: number }>;
}

const SECTION_OF_TAG: Record<string, string> = {
  w: "workspaces",
  f: "files",
  s: "symbols",
  e: "edges",
  a: "adapter_nodes",
  c: "change_set",
  n: "nodes",
  r: "radius",
  k: "collisions",
  x: "endpoints",
  l: "rule_uses",
  h: "health",
  d: "health_delta",
};

const utf8 = (text: string): number => Buffer.byteLength(text, "utf8");

/**
 * The short view of an upload for `codeplumb upload --dry-run --summary`: counts and sizes per field, no content. Keys are
 * sorted at every level so the same payload always prints the same text.
 */
export function summarisePayload(payload: DryRunPayload): PayloadSummary {
  const fields = new Map<string, { count: number; bytes: number }>();
  const add = (name: string, bytes: number, count = 1): void => {
    const entry = fields.get(name) ?? { count: 0, bytes: 0 };
    entry.count += count;
    entry.bytes += bytes;
    fields.set(name, entry);
  };
  let bytes = 0;
  let gzipBytes = 0;
  let parts = 0;
  if (payload.kind === "close") {
    const body = JSON.parse(payload.body) as Record<string, unknown>;
    for (const [name, value] of Object.entries(body)) add(name, utf8(JSON.stringify(value)));
    bytes = utf8(payload.body);
    gzipBytes = gzipSync(payload.body).length;
    parts = 1;
  } else if (payload.kind === "descriptions") {
    for (const body of payload.bodies) {
      const request = JSON.parse(body) as { descriptions: unknown[] };
      add("descriptions", utf8(JSON.stringify(request.descriptions)), request.descriptions.length);
      bytes += utf8(body);
      gzipBytes += gzipSync(body).length;
    }
    parts = payload.bodies.length;
  } else {
    for (const part of payload.parts) {
      const text = gunzipSync(part).toString("utf8");
      bytes += utf8(text);
      gzipBytes += part.length;
      for (const line of text.split("\n")) {
        if (line === "") continue;
        const tag = (JSON.parse(line) as { t: string }).t;
        add(SECTION_OF_TAG[tag] ?? tag, utf8(line));
      }
    }
    parts = payload.parts.length;
  }
  const sorted = [...fields.entries()].sort(([a], [b]) => cmp(a, b));
  return {
    kind: payload.kind,
    bytes,
    gzip_bytes: gzipBytes,
    parts,
    fields: Object.fromEntries(sorted),
  };
}

/**
 * Runs `fn` over a detached checkout of the commit `ref` names (resolved to a SHA first). `fn` gets paths whose `root`
 * is the temporary checkout and whose data directory is a temporary one (the user's config copied in), so it can
 * index into a store that is not the user's. The same safeguards as `buildMainSnapshotOfHead`: git hooks off, no
 * smudge or process filter run, leftovers of a killed earlier run swept, and the checkout and temporary directory
 * removed whether `fn` succeeds, fails or the process gets SIGINT or SIGTERM. Writes nothing into the user's working
 * tree or index. Throws when the ref does not resolve or cannot be checked out.
 */
export async function withDetachedCheckout<T>(
  paths: CodePlumbPaths,
  ref: string,
  fn: (tmpPaths: CodePlumbPaths) => Promise<T>,
): Promise<T> {
  const resolved = gitIn(
    paths.root,
    ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`],
    undefined,
    GIT_TIMEOUT_MS,
  );
  const sha = resolved.status === 0 ? resolved.stdout.trim() : "";
  if (!/^[0-9a-f]{40,64}$/.test(sha)) throw new Error(`cannot resolve ${ref} to a commit`);
  sweepUploadLeftovers(paths.root);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), TEMP_PREFIX));
  const dir = path.join(tmp, "repo");
  let added = false;
  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    if (added) removeWorktree(paths.root, dir);
    fs.rmSync(tmp, { recursive: true, force: true });
  };
  const onSignal = (signal: NodeJS.Signals): void => {
    cleanup();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    process.kill(process.pid, signal);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    const add = addWorktree(paths.root, dir, sha, GIT_TIMEOUT_MS);
    // A timed-out move may still have registered the worktree, so cleanup removes it either way.
    added = true;
    if (add.status !== 0)
      throw new Error(
        `cannot check out ${sha.slice(0, 12)}: ${gitFailure(add, "worktree add", GIT_TIMEOUT_MS)}`,
      );
    const root = fs.realpathSync(dir);
    const dataDir = path.join(tmp, "data");
    const tmpPaths: CodePlumbPaths = {
      ...paths,
      root,
      workspace: { file: paths.workspace.file, repos: [{ name: paths.repo, root }] },
      dataDir,
      dbPath: path.join(dataDir, "codeplumb.db"),
      overlayPath: path.join(dataDir, "overlay.db"),
      configPath: path.join(dataDir, "config.json"),
      catalogDir: path.join(dataDir, "catalog"),
      logsDir: path.join(dataDir, "logs"),
    };
    ensureDataDir(tmpPaths);
    if (fs.existsSync(paths.configPath)) fs.copyFileSync(paths.configPath, tmpPaths.configPath);
    return await fn(tmpPaths);
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    cleanup();
  }
}
