import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Adapter, AdapterNode } from "./adapters/framework.js";
import { parseProgram } from "./adapters/framework.js";
import { ADAPTERS, type ExternalRepos, runAdapters } from "./adapters/index.js";
import { type CodePlumbConfig, loadConfig } from "./config/index.js";
import { discoverFiles, discoverTargetFiles, isIndexable } from "./discover/index.js";
import { hashSymbol } from "./hash/index.js";
import { fileIdOfSymId, fileId as makeFileId, pathOfFileId, repoOfId } from "./ids.js";
import {
  createLangResolver,
  detectAllWorkspaces,
  langOfPath,
  languageOfPath,
  parseFile,
} from "./lang/index.js";
import { langIdByExtension } from "./lang/langs.js";
import { decodeParsed, encodeParsed, LazyParsedMap, ParseCache } from "./parse/cache.js";
import type { ParsedFile } from "./parse/index.js";
import { type CodePlumbPaths, ensureDataDir } from "./paths/index.js";
import { type LoadedRecipe, loadRecipe, recipeNotes } from "./recipe/load.js";
import { coveredSites, listProbeTextFiles, probeSourceFile, probeTextFile } from "./recipe/probes.js";
import { isQueryFile } from "./recipe/query-files.js";
import { type SkippedRule, saveTimedOutRules, storedTimedOutRules } from "./recipe/timed-out.js";
import type { SpecifierClass } from "./resolve/index.js";
import { SiblingFiles, type SiblingRepo } from "./resolve/sibling.js";
import { countLines } from "./rules/size.js";
import {
  emptyStats,
  existingScipFiles,
  type IndexerLang,
  indexerLangOf,
  KONDO_BINARY,
  type KondoAnalysis,
  type KondoFile,
  kondoSourcePaths,
  mapKondo,
  mapScipFiles,
  type PreciseRun,
  ProtoError,
  readKondoCache,
  restrictScipEdges,
  runIndexers,
  runKondo,
  SCIP_EDGE_KINDS,
  type ScipMadeSymbol,
  type ScipStats,
  scipHashesOf,
  withScipEdges,
  writeKondoCache,
} from "./scip/index.js";
import { refreshDescriptionFts } from "./search/descfts.js";
import { openStore, type Store, splitIdentifier } from "./store/index.js";
import type {
  AdapterNodeRecord,
  EdgeRecord,
  FileRecord,
  Layer,
  ParsedSymbol,
  SymbolKind,
  SymbolRecord,
  WorkspaceRecord,
} from "./types.js";
import { workspaceForPath } from "./workspace/index.js";

export interface IndexResult {
  files: number;
  symbols: number;
  functionLike: number;
  edges: number;
  unresolved: {
    specifier: string;
    from: string;
    reason?: "alias_not_static";
    alias?: string;
    /** A specifier several repos publish: the workspaces that do. */
    candidates?: string[];
  }[];
  /** Distinct (file, specifier) pairs by resolution class, for the whole run (used by the M1 benchmark). */
  specifierCounts: Record<SpecifierClass, number>;
  parseErrors: { file: string; errors: string[] }[];
  /** Notes on the repo's recipe (spec section 5), for stderr: no recipe, or a rule that was skipped. */
  recipeNotes: string[];
  /** Recipe rules skipped for lack of time in the layer this run wrote; absent when there are none. */
  timedOutRules?: SkippedRule[];
  /** Precise mode (spec section 11): present when a SCIP index was read. Counts of the index, summed over the repos that read one. */
  scip?: ScipStats;
  /** Precise mode: the indexers this run started, one per language, sorted by language (empty when none ran). */
  precise?: PreciseRun[];
  ms: number;
}

/** Above this many files to read, the adapters take longer than an edit hook has (spec section 14). */
export const DEFER_ADAPTERS_OVER = 300;
/** The kinds of edges only an adapter makes; a `contains` edge between routes is one too. */
const ADAPTER_EDGE_KINDS: ReadonlySet<string> = new Set(["serves", "handles", "requests", "reads", "writes"]);
const isAdapterEdge = (e: EdgeRecord): boolean =>
  ADAPTER_EDGE_KINDS.has(e.kind) || (e.kind === "contains" && e.src.startsWith("route:"));

const pendingAdaptersKey = (repo: string): string => `adapters_pending:${repo}`;
/** Repo-relative paths whose last index run deferred the adapters (`IndexOptions.deferAdapters`). */
export function pendingAdapterFiles(store: Store, repo: string): string[] {
  try {
    const v: unknown = JSON.parse(store.getMeta(pendingAdaptersKey(repo)) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export interface IndexOptions {
  layer: Layer;
  /** Repo-relative posix paths. When given, only these are re-indexed (plus importers whose edges changed). */
  files?: string[];
  /** In-memory text per repo-relative path (for example staged blobs); wins over the working tree. */
  sources?: Map<string, string>;
  /**
   * In a run given `sources`: a folder that holds the manifests of the commit being indexed, from which `depends_on`
   * is read. Without it such a run leaves the manifest rows as they are.
   */
  manifestRoot?: string;
  /**
   * Internal, set by `indexRepo` for the other repos of a targeted run: repo-relative paths of files to re-resolve
   * because a file they import in a sibling repo changed. They go through the importer walk.
   */
  reresolve?: string[];
  /** Use an already open store (the caller keeps ownership and closes it). Default: open `paths.dbPath`. */
  store?: Store;
  /** The adapters to run; default `ADAPTERS`. Tests use it to run one adapter alone. */
  adapters?: readonly Adapter<unknown>[];
  /**
   * Internal, for the base pass of the cross-repo lookup: write the repo `paths` names only, so no other repo is
   * re-resolved or re-linked because of what this run changes.
   */
  noSiblings?: boolean;
  /** Index the whole tree of only the repo `paths` names, not every repo of the workspace (a per-repo heal). */
  singleRepo?: boolean;
  /** A recipe to use instead of the one the layer reads (`codeplumb recipe check --nodes` applies a file it was given). */
  recipe?: LoadedRecipe;
  /**
   * A SCIP index of the repo `paths` names, as an absolute path (`codeplumb index --scip`). It wins over `precise.scip` of
   * the config for this run. Other repos of the workspace read their own `precise.scip`, if any.
   */
  scip?: string | string[];
  /**
   * Do not treat a SCIP document as stale because its file is newer than the index (the checkout is fresh, so every
   * file would be). The text check still applies: a document whose names are not in the file is ignored.
   */
  scipIgnoreMtime?: boolean;
  /** `false` turns precise mode off for this run (`--no-precise`): no indexer runs and no index in the data directory is read. */
  precise?: boolean;
  /**
   * `false` keeps a full main-layer run from starting any indexer (git hooks, `heal`, the upload's temporary checkout): it
   * still reads the indexes already in the data directory. Default: a full main-layer run starts them (spec section 11).
   */
  runIndexers?: boolean;
  /**
   * For the edit hooks, which have a time budget: on a targeted working-layer run of a repo with more than
   * `DEFER_ADAPTERS_OVER` files for the adapters to read, keep the stored adapter output (endpoints, tables, requests)
   * and note the files as pending. The next working-layer run without this option, which `refreshWorking` starts
   * before every query, brings it up to date (`pendingAdapterFiles`).
   */
  deferAdapters?: boolean;
  /** Read the parse cache in the data directory but never write, migrate or prune it (the cross-repo base pass). */
  parseCacheReadOnly?: boolean;
  /**
   * Internal, for `withRecipeStore`: skip SCIP, hashing, inferred edges, probes, FTS and manifest edges, storing only
   * files, symbols, and adapter nodes/edges.
   */
  recipeOnly?: boolean;
}

const READ_CONCURRENCY = 16;
/** Files parsed between two turns of the event loop (see `eventLoopTurn`). */
const TURN_EVERY = 100;
const TX_BATCH = 200;
const FUNCTION_LIKE: ReadonlySet<SymbolKind> = new Set(["function", "method", "component", "hook"]);

interface Entry {
  path: string;
  id: string;
  workspaceId: string;
  mtimeMs: number;
  /** undefined when the file could not be read (it no longer exists). */
  source?: string;
  contentHash?: string;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const warned = new Set<string>();
/** One stderr line per distinct message for the life of the process. */
function warnOnce(line: string): void {
  if (warned.has(line)) return;
  warned.add(line);
  process.stderr.write(`${line}\n`);
}
const sha256 = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");

/**
 * Text that an import of one of `paths` contains at its end: `/name"`, `/name'`, a template quote or `/name.` for the
 * file name without its extension (and, for an `index` file, for the folder name), and the quoted package name of the
 * workspace for an `index` file. A file whose text has none of these cannot be importing one of the paths, which is
 * how a file that was waiting for one (a missing file that now exists, a deleted one that is back) is found without
 * resolving every file.
 */
function importNeedles(paths: string[], workspaces: WorkspaceRecord[]): string[] {
  const names = new Set<string>();
  const quoted = new Set<string>();
  for (const p of paths) {
    const parts = p.split("/");
    const stem = (parts[parts.length - 1] ?? "").replace(/\.[^.]*$/, "");
    names.add(stem);
    if (stem === "index") {
      names.add(parts[parts.length - 2] ?? "");
      quoted.add(workspaceForPath(workspaces, p).name);
    }
  }
  names.delete("");
  quoted.delete("");
  const out: string[] = [];
  for (const n of names) out.push(`/${n}"`, `/${n}'`, `/${n}\``, `/${n}.`, `"${n}"`, `'${n}'`);
  for (const n of quoted) out.push(`"${n}"`, `'${n}'`);
  return out;
}

/**
 * Lets the event loop run once. The tree-sitter trees behind the Go parser (`@ast-grep/napi`) are freed by finalizers
 * that Node queues for the next turn of the loop, so a loop that never yields keeps every tree it has dropped. On
 * grafana (7,200 Go files) the parse loop alone held 3.9 GiB of native memory, against 1.7 GiB with a turn every
 * `TURN_EVERY` files (#358). Call it inside any long loop that parses Go.
 */
const eventLoopTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function mapPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function headSha(root: string): string | undefined {
  const r = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return r.status === 0 ? r.stdout.trim() || undefined : undefined;
}

async function readEntry(root: string, e: Entry, sources?: Map<string, string>): Promise<Entry> {
  const mem = sources?.get(e.path);
  if (mem !== undefined) return { ...e, source: mem, contentHash: sha256(Buffer.from(mem, "utf8")) };
  try {
    const bytes = await fs.promises.readFile(path.join(root, e.path));
    return { ...e, source: bytes.toString("utf8"), contentHash: sha256(bytes) };
  } catch {
    return e;
  }
}

const edgeKey = (e: EdgeRecord): string =>
  `${e.src}\0${e.dst}\0${e.kind}\0${e.confidence}\0${e.count}\0${JSON.stringify(e.evidence)}\0${e.fileId}\0${e.level ?? ""}\0${e.textFileId ?? ""}\0${e.source ?? ""}\0${e.calls === undefined ? "" : JSON.stringify(e.calls)}`;

/**
 * The duplicate links among a file's stored edges. They come from body hashes and vectors, not from resolving the
 * file, so a file rewritten only for its other edges keeps them.
 */
const similarLinks = (edges: EdgeRecord[]): EdgeRecord[] => edges.filter((e) => e.kind === "similar_to");

/**
 * The stored duplicate links of an edited file whose ends in the file kept their body. The links are rebuilt only with
 * the main layer, so without this a function nobody touched would leave its duplicate group until the next commit.
 */
function keptSimilarLinks(store: Store, id: string, symbols: readonly SymbolRecord[]): EdgeRecord[] {
  const links = similarLinks(store.effectiveEdgesOfFiles([id]));
  if (links.length === 0) return [];
  const hashNow = new Map(symbols.map((s) => [s.id, s.exactHash]));
  const same = new Set(
    store
      .effectiveSymbols({ fileId: id })
      .filter((s) => s.exactHash !== "" && hashNow.get(s.id) === s.exactHash)
      .map((s) => s.id),
  );
  return links.filter((e) => same.has(e.src) && (fileIdOfSymId(e.dst) !== id || same.has(e.dst)));
}

function sameEdges(a: EdgeRecord[], b: EdgeRecord[]): boolean {
  if (a.length !== b.length) return false;
  const ka = a.map(edgeKey).sort();
  const kb = b.map(edgeKey).sort();
  return ka.every((k, i) => k === kb[i]);
}

const nodeKey = (n: AdapterNodeRecord): string =>
  `${n.id}\0${n.kind}\0${n.ws}\0${n.label}\0${n.fileId}\0${JSON.stringify(n.data)}`;

function sameNodes(a: AdapterNodeRecord[], b: AdapterNodeRecord[]): boolean {
  if (a.length !== b.length) return false;
  const ka = a.map(nodeKey).sort();
  const kb = b.map(nodeKey).sort();
  return ka.every((k, i) => k === kb[i]);
}

function groupByFile<T extends { fileId: string }>(items: T[]): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const it of items) {
    const a = m.get(it.fileId) ?? [];
    a.push(it);
    m.set(it.fileId, a);
  }
  return m;
}

function readJsonHash(root: string, rel: string): { hash: string; mtimeMs: number } {
  try {
    const abs = path.join(root, rel);
    return { hash: sha256(fs.readFileSync(abs)), mtimeMs: fs.statSync(abs).mtimeMs };
  } catch {
    return { hash: "", mtimeMs: 0 };
  }
}

/**
 * Discovery, parse, hash, resolve, store. Deterministic: files are processed in path order.
 *
 * Targeted runs (`files`) still need every file's parse result, because the resolver follows barrels
 * through the whole export graph; unchanged files come from the parse cache (`parse/cache.ts`, keyed by
 * path and content hash) instead of being parsed again. Only the targets are hashed and written, plus any other file
 * whose resolved edges differ from the effective ones already stored (importers of a file whose
 * symbols changed). `depends_on` edges are stored on a `files` row for each workspace
 * `package.json` (id `file:<dir>/package.json`) in the main layer, so effective views return them.
 */
export async function indexRepo(paths: CodePlumbPaths, opts: IndexOptions): Promise<IndexResult> {
  const t0 = performance.now();
  const ownStore = !opts.store;
  if (ownStore) ensureDataDir(paths);
  const store = opts.store ?? openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
  try {
    // A run over the whole tree indexes every repo of the workspace, in name order; a targeted run (`files` or
    // `sources`, relative to the repo the command runs in) indexes that repo only.
    const whole = opts.files === undefined && opts.sources === undefined && !opts.singleRepo;
    const members = whole ? paths.workspace.repos : [{ name: paths.repo, root: paths.root }];
    // A repo that left the workspace file, or changed its name, loses its rows.
    if (whole && opts.layer === "main") {
      store.removeReposExcept(paths.workspace.repos.map((r) => r.name));
    }
    const cache = ParseCache.open(paths.dataDir, { readonly: opts.parseCacheReadOnly === true });
    const seen = new Set<string>();
    const results: IndexResult[] = [];
    // Every repo's workspaces are known before any repo is parsed, so an import in one repo can name a package of another.
    const known = discoverRepos(paths);
    try {
      // Client calls name endpoints of every repo, so a run that changes the endpoints of a repo re-links the others.
      const endpointsBefore = endpointSignatures(store, opts.layer, known);
      const changed = new Map<string, Set<string>>();
      for (const m of [...members].sort((a, b) => cmp(a.name, b.name))) {
        const out = new Set<string>();
        const r = await indexOneRepo(
          { ...paths, root: m.root, repo: m.name },
          { ...opts, scip: m.name === paths.repo ? opts.scip : undefined },
          store,
          cache,
          seen,
          known,
          out,
        );
        changed.set(m.name, out);
        results.push(r);
      }
      // A targeted run in one repo can change what files of the other repos resolve to (a renamed or removed export
      // that a sibling imports): their importers are re-resolved the same way, and those repos' importers after them.
      const done = new Set<string>();
      while (!whole && !opts.noSiblings && changed.size > 0) {
        const next = new Map<string, Set<string>>();
        for (const [from, ids] of changed) {
          const byRepo = new Map<string, string[]>();
          for (const id of store.effectiveImporters([...ids])) {
            const to = repoOfId(id);
            if (to === undefined || to === from || done.has(id) || !known.has(to)) continue;
            done.add(id);
            byRepo.set(to, [...(byRepo.get(to) ?? []), pathOfFileId(id)]);
          }
          for (const [to, files] of [...byRepo].sort((a, b) => cmp(a[0], b[0]))) {
            const k = known.get(to) as KnownRepo;
            const out = new Set<string>();
            const r = await indexOneRepo(
              { ...paths, root: k.root, repo: to },
              { layer: opts.layer, files: [], reresolve: files },
              store,
              cache,
              new Set(),
              known,
              out,
            );
            results.push(r);
            next.set(to, new Set([...(next.get(to) ?? []), ...out]));
          }
        }
        changed.clear();
        for (const [k, v] of next) if (v.size > 0) changed.set(k, v);
      }
      // A repo links its client calls against the endpoints the store holds for the other repos. Every repo whose
      // siblings' endpoints differ from what it linked against is linked again (the endpoints themselves do not
      // depend on the links, so one pass settles it).
      if (known.size > 1 && !opts.noSiblings) {
        const after = endpointSignatures(store, opts.layer, known);
        const moved = [...new Set([...endpointsBefore.keys(), ...after.keys()])].filter(
          (r) => endpointsBefore.get(r) !== after.get(r),
        );
        for (const [name, k] of [...known].sort((a, b) => cmp(a[0], b[0]))) {
          if (!moved.some((r) => r !== name)) continue;
          await indexOneRepo(
            { ...paths, root: k.root, repo: name },
            { layer: opts.layer, files: [] },
            store,
            cache,
            new Set(),
            known,
            new Set(),
          );
        }
      }
      // Cache entries of files that no longer exist are only pruned when this run saw the whole tree of every repo.
      if (whole) cache?.prune(seen);
      // A repo that left the workspace and came back has no search rows: put its stored descriptions back into them.
      if (whole && opts.layer === "main") refreshDescriptionFts(store);
    } finally {
      cache?.close();
    }
    const merged = mergeResults(results, Math.round(performance.now() - t0));
    // Read from the store, not from each pass: a later pass of a repo may have completed what an earlier one did not.
    const timedOut = members.flatMap((m) => storedTimedOutRules(store.db, opts.layer, m.name));
    return timedOut.length > 0 ? { ...merged, timedOutRules: timedOut } : merged;
  } finally {
    if (ownStore) store.close();
  }
}

/**
 * The endpoint nodes of the repos of the workspace that a run of `layer` links against: the main layer reads main rows
 * only (a commit never links to another repo's uncommitted endpoints), the working layer reads both.
 */
function endpointsOf(store: Store, layer: Layer, known: Map<string, KnownRepo>): AdapterNodeRecord[] {
  const nodes =
    layer === "main" ? store.mainAdapterNodes("endpoint") : store.effectiveAdapterNodes({ kind: "endpoint" });
  // A repo that left the workspace may still hold rows until a whole run drops them: they are not candidates.
  return nodes.filter((n) => known.has(repoOfId(n.fileId) ?? ""));
}

/** Per repo, a text that changes when its endpoints do (id, label and data of every endpoint node). */
function endpointSignatures(store: Store, layer: Layer, known: Map<string, KnownRepo>): Map<string, string> {
  const by = new Map<string, string[]>();
  for (const n of endpointsOf(store, layer, known)) {
    const repo = repoOfId(n.fileId) ?? "";
    by.set(repo, [...(by.get(repo) ?? []), `${n.id}\0${n.label}\0${JSON.stringify(n.data)}`]);
  }
  return new Map([...by].map(([repo, rows]) => [repo, rows.join("\n")]));
}

/** The endpoints and workspaces the other repos of the workspace stored. */
function externalOf(store: Store, known: Map<string, KnownRepo>, repo: string, layer: Layer): ExternalRepos {
  if (known.size < 2) return { nodes: [], workspaces: [] };
  const nodes = endpointsOf(store, layer, known)
    .filter((n) => repoOfId(n.fileId) !== repo && n.ws !== null)
    .map((n) => ({ ...n, kind: "endpoint" as const, ws: n.ws as string }));
  const workspaces = [...known].filter(([name]) => name !== repo).flatMap(([, k]) => k.workspaces);
  return { nodes, workspaces };
}

interface KnownRepo {
  root: string;
  config: CodePlumbConfig;
  workspaces: WorkspaceRecord[];
  /** The repo-relative paths its own index pass keeps, found when first asked for. */
  discovered(paths: CodePlumbPaths): ReadonlySet<string>;
}

/** The config and workspaces of every repo of the workspace (the repo the command runs in included). */
function discoverRepos(paths: CodePlumbPaths): Map<string, KnownRepo> {
  const repos = paths.workspace.repos.some((r) => r.name === paths.repo)
    ? paths.workspace.repos
    : [...paths.workspace.repos, { name: paths.repo, root: paths.root }];
  const known = new Map<string, KnownRepo>();
  for (const r of repos) {
    const config = loadConfig({ ...paths, root: r.root, repo: r.name });
    const workspaces = detectAllWorkspaces(r.root, config, r.name);
    let found: Set<string> | undefined;
    known.set(r.name, {
      root: r.root,
      config,
      workspaces,
      discovered: (p) => {
        found ??= new Set(
          discoverFiles({ ...p, root: r.root, repo: r.name }, config, workspaces).map((d) => d.path),
        );
        return found;
      },
    });
  }
  return known;
}

function siblingsOf(paths: CodePlumbPaths, repo: string, known: Map<string, KnownRepo>): SiblingRepo[] {
  return [...known]
    .filter(([name]) => name !== repo)
    .map(([name, k]) => ({
      repo: name,
      root: k.root,
      workspaces: k.workspaces,
      parsed: new SiblingFiles(name, k.root, () => k.discovered(paths)),
    }));
}

function mergeResults(parts: IndexResult[], ms: number): IndexResult {
  const first = parts[0] as IndexResult;
  if (parts.length === 1) return { ...first, ms };
  const out: IndexResult = { ...first, ms, unresolved: [], parseErrors: [], recipeNotes: [] };
  out.files = 0;
  out.symbols = 0;
  out.functionLike = 0;
  out.edges = 0;
  out.specifierCounts = { ...first.specifierCounts };
  for (const k of Object.keys(out.specifierCounts) as SpecifierClass[]) out.specifierCounts[k] = 0;
  delete out.scip;
  delete out.precise;
  for (const r of parts) {
    if (r.precise) out.precise = [...(out.precise ?? []), ...r.precise];
    if (r.scip) {
      const s: ScipStats = out.scip ?? emptyStats();
      s.otherRefs += r.scip.otherRefs;
      s.documents += r.scip.documents;
      s.edges += r.scip.edges;
      s.unmapped += r.scip.unmapped;
      s.external += r.scip.external;
      s.unmodeled += r.scip.unmodeled;
      s.memberRefs += r.scip.memberRefs;
      s.stale += r.scip.stale;
      s.overlap += r.scip.overlap;
      s.kept += r.scip.kept;
      out.scip = s;
    }
    out.files += r.files;
    out.symbols += r.symbols;
    out.functionLike += r.functionLike;
    out.edges += r.edges;
    out.unresolved.push(...r.unresolved);
    out.parseErrors.push(...r.parseErrors);
    out.recipeNotes.push(...r.recipeNotes);
    for (const k of Object.keys(out.specifierCounts) as SpecifierClass[]) {
      out.specifierCounts[k] += r.specifierCounts[k];
    }
  }
  if (out.precise) out.precise.sort((a, b) => cmp(a.lang, b.lang));
  return out;
}

/** One repo of the workspace, indexed with its own root, git state, recipe and excludes. `paths.root` and `paths.repo` name it. */
async function indexOneRepo(
  paths: CodePlumbPaths,
  opts: IndexOptions,
  store: Store,
  cache: ParseCache | undefined,
  seen: Set<string>,
  known: Map<string, KnownRepo>,
  changedOut: Set<string>,
): Promise<IndexResult> {
  const t0 = performance.now();
  const { layer, sources } = opts;
  const root = paths.root;
  const repo = paths.repo;
  // Describe-side code (fact sheets, templates) reads file text and finds the repo's root in the store.
  store.upsertRepo(repo, root);
  const { config, workspaces } = known.get(repo) as KnownRepo;

  // 1. Which files exist, and which of them are targets of this run.
  const prof = process.env.CODEPLUMB_PROFILE === "1";
  const pTimes: Record<string, number> = {};
  const pAdd = (k: string, dt: number): void => {
    if (prof) pTimes[k] = (pTimes[k] ?? 0) + dt;
  };
  let p0 = 0;
  // Load recipe early so we can detect query files and decide whether the O(edit) targeted path applies.
  const recipe =
    opts.recipe ?? loadRecipe(root, { layer }, { requireApproval: config.recipes.requireApproval });
  const targets = new Set<string>();
  if (opts.files) {
    for (const raw of opts.files) {
      const p = raw.split(path.sep).join("/").replace(/^\.\//, "");
      if (!isIndexable(p, config)) continue;
      targets.add(p);
    }
  }
  const queryIds = new Set(
    (opts.files ?? [])
      .map((raw) => raw.split(path.sep).join("/").replace(/^\.\//, ""))
      .filter((p) => !isIndexable(p, config) && isQueryFile(recipe.recipe, p))
      .map((p) => makeFileId(repo, p)),
  );
  const scipRaw = opts.scip ?? config.precise?.scip;
  let scipFiles = (scipRaw === undefined ? [] : Array.isArray(scipRaw) ? scipRaw : [scipRaw]).map((f) =>
    path.resolve(root, f),
  );
  const recipeOnly = opts.recipeOnly === true;
  const preciseActive =
    !recipeOnly &&
    scipRaw === undefined &&
    opts.precise !== false &&
    config.precise?.mode !== "off" &&
    process.env.CODEPLUMB_PRECISE !== "off";
  if (preciseActive && !(layer === "main" && !opts.files && !sources && opts.runIndexers !== false)) {
    scipFiles = existingScipFiles(paths.dataDir, repo);
  }

  // O(edit) fast path for targeted working-layer updates of already-indexed files (no full-repo git ls-files,
  // no full-repo read/hash, no full parse-cache loadAll, no full .scip protobuf decode). Newly created files,
  // query files, explicit --scip, and cross-repo reresolve fall back to the full path so importNeedles and
  // cross-file definitions stay exact. An edit hook (`deferAdapters`) takes it for a new file too: the file's own
  // symbols and edges and those of the other edited files are right at once, and the file stays pending until a
  // run that does not defer reads the repo for it, which finds any committed file that was waiting for it.
  let existingFiles: Map<string, FileRecord> | undefined;
  let fastTargeted = false;
  let newOnFastPath = false;
  /** Pending files with no main row: no run has looked for their importers in the whole repo yet. */
  const pendingNew = new Set<string>();
  // Read for every working run, also one with no targets: it must not forget them when it writes the note back.
  if (layer === "working") {
    const pending = pendingAdapterFiles(store, repo);
    if (pending.length > 0) {
      const inMain = new Set(store.mainFiles().map((f) => f.path));
      for (const p of pending) if (!inMain.has(p) && isIndexable(p, config)) pendingNew.add(p);
    }
  }
  if (
    layer === "working" &&
    opts.files !== undefined &&
    opts.files.length > 0 &&
    sources === undefined &&
    (opts.reresolve === undefined || opts.reresolve.length === 0) &&
    scipRaw === undefined &&
    queryIds.size === 0 &&
    targets.size > 0
  ) {
    existingFiles = new Map();
    for (const f of store.effectiveFiles()) {
      if (languageOfPath(f.path) !== undefined) existingFiles.set(f.id, f);
    }
    const known = [...targets].every(
      (p) => existingFiles?.has(makeFileId(repo, p)) && (opts.deferAdapters === true || !pendingNew.has(p)),
    );
    if (existingFiles.size > 0 && (known || opts.deferAdapters === true)) {
      fastTargeted = true;
      newOnFastPath = !known;
      // Do not decode the full .scip protobuf on single-file working edits; untouched files and unchanged
      // importers keep their stored SCIP edges below.
      scipFiles = [];
    }
  }

  const entries = new Map<string, Entry>();
  const parsed = new LazyParsedMap();
  let present: Entry[] = [];
  let entriesById = new Map<string, Entry>();
  const readEntrySync = (e: Entry): Entry => {
    if (e.source !== undefined) return e;
    try {
      const bytes = fs.readFileSync(path.join(root, e.path));
      const filled: Entry = { ...e, source: bytes.toString("utf8"), contentHash: sha256(bytes) };
      entriesById.set(e.id, filled);
      return filled;
    } catch {
      return e;
    }
  };
  /** True when this run kept the stored adapter output instead of recomputing it. */
  let adaptersDeferred = false;
  const adapterFiles = (): {
    path: string;
    id: string;
    workspaceId: string;
    source: string;
  }[] => {
    if (!fastTargeted) {
      return present.map((e) => ({
        path: e.path,
        id: e.id,
        workspaceId: e.workspaceId,
        source: e.source as string,
      }));
    }
    const activeAdapters = opts.adapters ?? ADAPTERS;
    const dummyCtx = {
      root,
      repo,
      workspaces,
      files: [],
      parsed,
      resolver,
      recipe,
    };
    const applyingWsIds = new Set<string>();
    for (const a of activeAdapters) {
      for (const ws of workspaces) {
        if (a.appliesTo(ws, dummyCtx)) applyingWsIds.add(ws.id);
      }
    }
    if (applyingWsIds.size === 0) return [];
    const subset = new Set<string>(present.map((e) => e.id));
    for (const e of entriesById.values()) {
      if (applyingWsIds.has(e.workspaceId)) subset.add(e.id);
    }
    if (opts.deferAdapters !== true || subset.size <= DEFER_ADAPTERS_OVER)
      for (const id of store.filesWithAdapterOutput()) subset.add(id);
    if (opts.deferAdapters === true && subset.size > DEFER_ADAPTERS_OVER) {
      // Only the edited files and what they import: enough to see which of their own sites a rule covers.
      adaptersDeferred = true;
      subset.clear();
      let level = present.map((e) => e.id);
      for (let depth = 0; depth < 3 && subset.size < DEFER_ADAPTERS_OVER; depth++) {
        const next: string[] = [];
        for (const id of level) {
          if (subset.has(id) || subset.size >= DEFER_ADAPTERS_OVER) continue;
          subset.add(id);
          const pf = parsed.get(id);
          for (const spec of [
            ...(pf?.imports ?? []).map((i) => i.specifier),
            ...(pf?.exports ?? []).flatMap((x) => x.fromSpecifier ?? []),
          ]) {
            const t = resolver.resolveSpecifier(id, spec);
            if (t.kind === "file") next.push(t.fileId);
          }
        }
        level = next;
      }
    }
    const out: { path: string; id: string; workspaceId: string; source: string }[] = [];
    for (const id of subset) {
      const e = entriesById.get(id);
      if (!e) continue;
      const loaded = readEntrySync(e);
      if (loaded.source === undefined) continue;
      if (!parsed.has(id) || parsed.get(id) === undefined) continue;
      out.push({ path: loaded.path, id: loaded.id, workspaceId: loaded.workspaceId, source: loaded.source });
    }
    return out;
  };

  if (fastTargeted && existingFiles) {
    for (const f of existingFiles.values()) {
      entries.set(f.path, {
        path: f.path,
        id: f.id,
        workspaceId: f.workspaceId ?? workspaceForPath(workspaces, f.path).id,
        mtimeMs: f.mtimeMs,
        contentHash: f.contentHash,
      });
    }
    const targetList = [...targets];
    const discoveredTargets = discoverTargetFiles(paths, config, workspaces, targetList);
    const liveTargets = new Set(discoveredTargets.map((d) => d.path));
    const toRead: Entry[] = [];
    for (const d of discoveredTargets) {
      const e: Entry = {
        path: d.path,
        id: makeFileId(repo, d.path),
        workspaceId: d.workspaceId,
        mtimeMs: d.mtimeMs,
      };
      entries.set(d.path, e);
      toRead.push(e);
    }
    // Remove targets that were deleted or became skipped/unindexable on disk.
    for (const p of targetList) {
      if (!liveTargets.has(p)) entries.delete(p);
    }
    entriesById = new Map([...entries.values()].map((e) => [e.id, e]));
    const readTargets = await mapPool(toRead, READ_CONCURRENCY, (e) => readEntry(root, e, sources));
    present = readTargets.filter((e) => e.source !== undefined);
    const presentTargetIds = new Set(present.map((e) => e.id));
    for (const e of present) entriesById.set(e.id, e);

    // Register all other known repo files for lazy on-demand loading via ParseCache.get / disk fallback.
    for (const e of entries.values()) {
      if (!presentTargetIds.has(e.id) && !targets.has(e.path)) {
        parsed.addKnown(e.id);
      }
    }
    parsed.setLoader((id) => {
      const e = entriesById.get(id);
      if (!e) return undefined;
      if (e.contentHash !== undefined) {
        const hit = cache?.get(id);
        if (hit && hit.hash === `${repo}\n${e.contentHash}`) return decodeParsed(hit.data);
      }
      const loaded = readEntrySync(e);
      if (loaded.source === undefined) return undefined;
      const hit = cache?.get(id);
      if (hit && hit.hash === `${repo}\n${loaded.contentHash}`) return decodeParsed(hit.data);
      const pf = parseFile(repo, loaded.path, loaded.source);
      cache?.save([{ key: id, hash: `${repo}\n${loaded.contentHash}`, data: encodeParsed(pf) }]);
      return pf;
    });

    const fresh: { key: string; hash: string; data: string }[] = [];
    for (const e of present) {
      seen.add(e.id);
      const hit = cache?.get(e.id);
      if (hit && hit.hash === `${repo}\n${e.contentHash}`) {
        parsed.setRaw(e.id, hit.data);
        continue;
      }
      const pf = parseFile(repo, e.path, e.source as string);
      parsed.set(e.id, pf);
      fresh.push({ key: e.id, hash: `${repo}\n${e.contentHash}`, data: encodeParsed(pf) });
    }
    if (fresh.length > 0) cache?.save(fresh);
  } else {
    p0 = prof ? performance.now() : 0;
    const discovered = discoverFiles(paths, config, workspaces);
    pAdd("discover", prof ? performance.now() - p0 : 0);
    for (const d of discovered) {
      entries.set(d.path, {
        path: d.path,
        id: makeFileId(repo, d.path),
        workspaceId: d.workspaceId,
        mtimeMs: d.mtimeMs,
      });
    }
    if (opts.files) {
      for (const p of targets) {
        if (!entries.has(p)) {
          entries.set(p, {
            path: p,
            id: makeFileId(repo, p),
            workspaceId: workspaceForPath(workspaces, p).id,
            mtimeMs: 0,
          });
        }
      }
    }
    for (const [p] of sources ?? []) {
      if (!entries.has(p) && isIndexable(p, config)) {
        entries.set(p, {
          path: p,
          id: makeFileId(repo, p),
          workspaceId: workspaceForPath(workspaces, p).id,
          mtimeMs: 0,
        });
      }
    }

    // 2. Read (bounded concurrency) and parse everything the resolver needs.
    const list = [...entries.values()].sort((a, b) => cmp(a.path, b.path));
    p0 = prof ? performance.now() : 0;
    const read = await mapPool(list, READ_CONCURRENCY, (e) => readEntry(root, e, sources));
    pAdd("readFiles", prof ? performance.now() - p0 : 0);
    present = read.filter((e) => e.source !== undefined);
    entriesById = new Map(present.map((e) => [e.id, e]));
    p0 = prof ? performance.now() : 0;
    const cached = cache?.loadAll();
    pAdd("cacheLoad", prof ? performance.now() - p0 : 0);
    const fresh: { key: string; hash: string; data: string }[] = [];
    let parsedCount = 0;
    for (const e of present) {
      seen.add(e.id);
      if (++parsedCount % TURN_EVERY === 0) await eventLoopTurn();
      const hit = cached?.get(e.id);
      if (hit && hit.hash === `${repo}\n${e.contentHash}`) {
        parsed.setRaw(e.id, hit.data);
        continue;
      }
      const tP = prof ? performance.now() : 0;
      const pf = parseFile(repo, e.path, e.source as string);
      pAdd("parseFile", prof ? performance.now() - tP : 0);
      parsed.set(e.id, pf);
      const tE = prof ? performance.now() : 0;
      fresh.push({ key: e.id, hash: `${repo}\n${e.contentHash}`, data: encodeParsed(pf) });
      pAdd("encodeParsed", prof ? performance.now() - tE : 0);
    }
    p0 = prof ? performance.now() : 0;
    cache?.save(fresh);
    pAdd("cacheSave", prof ? performance.now() - p0 : 0);
  }

  const resolver = createLangResolver({
    root,
    repo,
    workspaces,
    parsed,
    siblings: siblingsOf(paths, repo, known),
  });
  store.upsertWorkspaces(workspaces);

  // Precise mode (spec section 11): for the files a SCIP index covers, its edges replace the inferred ones of the kinds
  // it writes. Every place that resolves a file's edges goes through `edgesOf`, so an importer that is re-resolved
  // keeps the edges the index gave it.
  let scipStats: ScipStats | undefined;
  let scipEdges: Map<string, EdgeRecord[]> | undefined;
  /** What the index says about each file it covers (`withScipEdges`); absent for the files clj-kondo covers. */
  let scipSites: Map<string, Map<string, boolean>> | undefined;
  /** By file id, the inferred edges kept because the index did not resolve them. */
  const keptInferred = new Map<string, number>();
  /** Nodes the index adds to files where the parser found none (Rust items a macro call makes; spec section 11). */
  let scipSymbols: Map<string, ScipMadeSymbol[]> | undefined;
  let preciseRuns: PreciseRun[] | undefined;
  // CODEPLUMB_PRECISE=off has the effect of `precise.mode: "off"` (the test suite sets it so no real indexer runs).
  if (preciseActive) {
    if (layer === "main" && !opts.files && !sources && opts.runIndexers !== false) {
      // A full main-layer run starts the indexer of each language present and reads what they wrote.
      const filesByLang = new Map<IndexerLang, string[]>();
      const langs = new Set<IndexerLang>();
      for (const e of present) {
        const l = indexerLangOf(langIdByExtension(e.path));
        if (l) {
          langs.add(l);
          const list = filesByLang.get(l) ?? [];
          list.push(e.path);
          filesByLang.set(l, list);
        }
      }
      const ran = await runIndexers({
        root,
        repo,
        dataDir: paths.dataDir,
        langs,
        timeoutMs: config.precise?.timeoutMs,
        maxHeapMb: config.precise?.maxHeapMb,
        concurrency: config.precise?.concurrency,
        shardFiles: config.precise?.shardFiles,
        goos: config.precise?.goos,
        files: filesByLang,
        packages: workspaces.map((w) => w.dir),
        // Only of a file nobody wrote to while the indexer ran: it may have read either version.
        hashOf: (p) => {
          const e = entriesById.get(makeFileId(repo, p));
          if (!e?.contentHash) return undefined;
          return fs.statSync(path.join(root, p), { throwIfNoEntry: false })?.mtimeMs === e.mtimeMs
            ? e.contentHash
            : undefined;
        },
        warn: warnOnce,
      });
      preciseRuns = ran.runs;
      scipFiles = ran.files;
    }
  }
  if (scipFiles.length > 0) {
    const byPath = new Map(present.map((e) => [e.path, e]));
    const known = new Set<string>(present.map((e) => e.id));
    const lookup = (p: string) => {
      const e = byPath.get(p);
      const pf = e ? parsed.get(e.id) : undefined;
      if (!e || !pf) return undefined;
      for (const sym of pf.symbols) known.add(sym.id);
      return {
        id: e.id,
        source: e.source as string,
        contentHash: e.contentHash as string,
        mtimeMs: e.mtimeMs,
        symbols: pf.symbols,
      };
    };
    const existing = scipFiles.filter((f) => {
      if (fs.existsSync(f)) return true;
      warnOnce(`codeplumb: SCIP index ${f} not found; keeping inferred edges`);
      return false;
    });
    if (existing.length > 0) {
      try {
        const r = await mapScipFiles(existing, lookup, {
          ignoreMtime: opts.scipIgnoreMtime === true,
          root,
          hashesOf: scipHashesOf,
        });
        for (const list of r.symbols?.values() ?? []) for (const sym of list) known.add(sym.id);
        // Only edges between nodes of this index: a SCIP file made from another state of the tree adds no other names.
        restrictScipEdges(r, known);
        scipEdges = r.edges;
        scipSymbols = r.symbols;
        scipStats = r.stats;
        scipSites = r.sites;
      } catch (err) {
        if (!(err instanceof ProtoError)) throw err;
        throw new Error(`${existing.join(", ")} is not a readable SCIP index: ${err.message}`);
      }
    }
  }
  // Clojure has no SCIP indexer: its precise edges come from clj-kondo's analysis (spec section 11, "Clojure"). A full
  // main-layer run runs clj-kondo and caches the analysis; other runs read the cache, per file while its hash still
  // matches. A missing or failing clj-kondo keeps the Clojure resolver's edges and never fails the run.
  // In `fastTargeted`, skip clj-kondo whole-repo cache mapping unless needed.
  if (preciseActive && !fastTargeted) {
    const clj = present.filter((e) => langIdByExtension(e.path) === "clojure" && parsed.has(e.id));
    if (clj.length > 0) {
      const fresh = layer === "main" && !opts.files && !sources && opts.runIndexers !== false;
      let analysis: KondoAnalysis | undefined;
      let hashes: Record<string, string> = {};
      if (fresh) {
        const t0 = performance.now();
        const kondoPaths = kondoSourcePaths(
          root,
          workspaces.map((w) => w.dir),
        );
        const ran =
          kondoPaths.length === 0
            ? ({ kind: "failed", reason: "no source folder found" } as const)
            : await runKondo({ root, paths: kondoPaths, timeoutMs: config.precise?.timeoutMs });
        const ms = Math.round(performance.now() - t0);
        preciseRuns = preciseRuns ?? [];
        preciseRuns.push({
          lang: "clojure",
          status: ran.kind === "ok" ? "ok" : ran.kind,
          ms,
        });
        if (ran.kind === "ok") {
          analysis = ran.analysis;
          hashes = Object.fromEntries(clj.map((e) => [e.path, e.contentHash as string]));
          writeKondoCache(paths.dataDir, repo, { hashes, analysis });
        } else if (ran.kind === "missing") {
          warnOnce(`codeplumb: ${KONDO_BINARY} not found; clojure keeps inferred edges`);
        } else {
          warnOnce(`codeplumb: ${KONDO_BINARY} failed (${ran.reason}); clojure keeps inferred edges`);
        }
      } else {
        const cache = readKondoCache(paths.dataDir, repo);
        if (cache) {
          analysis = cache.analysis;
          hashes = cache.hashes;
        }
      }
      if (analysis) {
        const files = new Map<string, KondoFile>();
        for (const e of clj) {
          const pf = parsed.get(e.id);
          if (!pf || hashes[e.path] !== e.contentHash) continue;
          let lines: string[] | undefined;
          try {
            lines = fs.readFileSync(path.join(root, e.path), "utf8").split(/\r?\n/);
          } catch {
            lines = undefined;
          }
          files.set(e.path, { id: e.id, symbols: pf.symbols, ...(lines ? { lines } : {}) });
        }
        const r = mapKondo(analysis, files);
        scipEdges ??= new Map();
        for (const [id, list] of r.edges) scipEdges.set(id, list);
      }
    }
  }
  const edgesOf = (id: string): EdgeRecord[] => {
    const inferred = resolver.edgesForFile(id);
    const scip = scipEdges?.get(id);
    if (!scip) return inferred;
    // A file clj-kondo covers has no `sites` of a SCIP index: its inferred edges are replaced.
    const known =
      scipSites && langIdByExtension(id) !== "clojure"
        ? {
            sites: scipSites.get(id) ?? new Map<string, boolean>(),
            covers: (f: string) => scipEdges?.has(f) === true,
          }
        : undefined;
    const merged = withScipEdges(inferred, scip, known);
    keptInferred.set(id, merged.kept);
    return merged.edges;
  };

  // Framework adapters (routes, server functions, Hono endpoints). Their results depend on other files (route
  // parents, mounts across imports, loader calls), so they run over the full read set on every run; each node and
  // edge is then stored with the file it names, replaced per file like symbols.
  p0 = prof ? performance.now() : 0;
  const routes = runAdapters(
    {
      root,
      repo,
      workspaces,
      recipe,
      // The framework adapters read TypeScript only; the recipe adapter also reads Go (`Adapter.languages`).
      files: adapterFiles(),
      parsed,
      resolver,
      external: externalOf(store, known, repo, layer),
    },
    opts.adapters,
  );
  pAdd("adapters", prof ? performance.now() - p0 : 0);
  const routeEdges = groupByFile(adaptersDeferred ? [] : routes.edges);
  const routeNodes = groupByFile(adaptersDeferred ? [] : routes.nodes);
  if (adaptersDeferred) {
    // The edited files keep their stored output, minus the edges of symbols they no longer have.
    const ids = present.map((e) => e.id);
    const live = new Set(ids.flatMap((id) => (parsed.get(id)?.symbols ?? []).map((s) => s.id)));
    const gone = (symId: string): boolean => {
      const f = symId.startsWith("sym:") ? fileIdOfSymId(symId) : undefined;
      return f !== undefined && ids.includes(f) && !live.has(symId);
    };
    for (const e of store.effectiveEdgesOfFiles(ids)) {
      if (!isAdapterEdge(e) || gone(e.src) || gone(e.dst)) continue;
      const list = routeEdges.get(e.fileId);
      if (list) list.push(e);
      else routeEdges.set(e.fileId, [e]);
    }
    for (const [id, nodes] of groupByFile(store.effectiveAdapterNodesOfFiles(ids)))
      routeNodes.set(id, nodes as AdapterNode[]);
  }

  // A query file (a text file a recipe's `query` rule reads) has no syntax tree: an edit or deletion of it rewrites
  // the files whose edges come from it, those that name it now and those that named it before.
  const queryOwners = new Set<string>();
  if (queryIds.size > 0) {
    for (const e of routes.edges) {
      if (e.textFileId && queryIds.has(e.textFileId)) queryOwners.add(e.fileId);
    }
    const stored = store.db.prepare("SELECT DISTINCT file_id FROM edges WHERE text_file_id = ?");
    for (const id of queryIds) {
      for (const r of stored.all(id) as { file_id: string }[]) queryOwners.add(r.file_id);
    }
    for (const id of queryOwners) {
      const p = pathOfFileId(id);
      if (entries.has(p)) targets.add(p);
    }
  }

  // 3. Decide what to write.
  const full = !opts.files;
  const existsNow = new Set((fastTargeted ? [...entries.values()] : present).map((e) => e.id));
  const mainFiles = new Map<string, FileRecord>();
  for (const row of store.db
    .prepare("SELECT id, content_hash FROM files WHERE layer = 'main' AND deleted = 0 AND repo = ?")
    .all(repo) as { id: string; content_hash: string }[]) {
    mainFiles.set(row.id, {
      id: row.id,
      path: "",
      lang: "typescript",
      workspaceId: null,
      contentHash: row.content_hash,
      mtimeMs: 0,
      deleted: false,
    });
  }

  const toWrite: Entry[] = [];
  const clearWorking: string[] = [];
  const markDeleted: string[] = [];
  for (const e of present) {
    if (!full && !targets.has(e.path) && !sources?.has(e.path)) continue;
    if (layer === "working" && !queryOwners.has(e.id)) {
      const m = mainFiles.get(e.id);
      if (m && m.contentHash === e.contentHash) {
        clearWorking.push(e.id);
        continue;
      }
    }
    toWrite.push(e);
  }
  const missing = (full ? [...mainFiles.keys()] : [...targets].map((p) => makeFileId(repo, p))).filter(
    (id) => !existsNow.has(id),
  );
  // package.json rows carrying depends_on edges are not source files; never treat them as deleted.
  const wsEdges = resolver.workspaceEdges();
  const pkgIds = new Set(wsEdges.map((e) => e.fileId));
  for (const id of missing) if (!(full && pkgIds.has(id))) markDeleted.push(id);

  // 4. Write per file, one transaction per TX_BATCH files.
  const written = new Set<string>();
  const result: IndexResult = {
    files: 0,
    symbols: 0,
    functionLike: 0,
    edges: 0,
    unresolved: [],
    specifierCounts: {
      file: 0,
      external: 0,
      builtin: 0,
      virtual: 0,
      generated: 0,
      excluded: 0,
      ambiguous: 0,
      unresolved: 0,
    },
    parseErrors: [],
    recipeNotes: recipeNotes(recipe),
    ...(scipStats ? { scip: scipStats } : {}),
    ...(preciseRuns && preciseRuns.length > 0 ? { precise: preciseRuns } : {}),
    ms: 0,
  };
  // fts_symbols has no index on symbol_id (UNINDEXED column), so a per-symbol delete scans the whole
  // table. A full main index therefore rebuilds the table in one pass, carrying over any
  // description-derived columns, instead of upserting symbol by symbol.
  const rebuildFts = full && layer === "main" && !recipeOnly;
  const prevFts = new Map<string, { suggested: string; behavior: string; terms: string }>();
  const ftsInsert = store.db.prepare(
    `INSERT INTO fts_symbols(symbol_id, name_tokens, suggested_name, path, behavior, search_terms)
       VALUES (?, ?, ?, ?, ?, ?)`,
  );
  if (rebuildFts) {
    // Only this repo's search rows are rebuilt; those of the other repos of the workspace stay.
    const symPrefix = `sym:${repo}:`;
    for (const r of store.db
      .prepare(
        "SELECT symbol_id, suggested_name, behavior, search_terms FROM fts_symbols WHERE substr(symbol_id, 1, ?) = ?",
      )
      .all(symPrefix.length, symPrefix) as {
      symbol_id: string;
      suggested_name: string;
      behavior: string;
      search_terms: string;
    }[]) {
      prevFts.set(r.symbol_id, {
        suggested: r.suggested_name,
        behavior: r.behavior,
        terms: r.search_terms,
      });
    }
    store.tx(() =>
      store.db
        .prepare("DELETE FROM fts_symbols WHERE substr(symbol_id, 1, ?) = ?")
        .run(symPrefix.length, symPrefix),
    );
  }
  // A targeted run looks FTS rows up by rowid: one scan of the table per write batch instead of one per symbol
  // (a delete by the UNINDEXED symbol_id column scans the whole table; on 9,000 symbols that was most of a
  // 20-file refresh). Rebuilt at the start of every batch transaction, so a concurrent writer is seen. An edit reads only
  // the rows whose `path` column matches its file (a superset: they are keyed by symbol id below), which the index of
  // the table finds without reading the other rows.
  let ftsRowids: Map<string, number[]> | null = null;
  const ftsDelete = store.db.prepare("DELETE FROM fts_symbols WHERE rowid = ?");
  let ftsRowidsPath: string | undefined;
  const rowidsOf = (p: string): Map<string, number[]> => {
    const byPath = fastTargeted && /[a-z0-9]/i.test(p) ? p : undefined;
    if (ftsRowids && ftsRowidsPath === byPath) return ftsRowids;
    ftsRowidsPath = byPath;
    const map = new Map<string, number[]>();
    const rows = (
      byPath === undefined
        ? store.db.prepare("SELECT rowid AS r, symbol_id AS id FROM fts_symbols").all()
        : store.db
            .prepare("SELECT rowid AS r, symbol_id AS id FROM fts_symbols WHERE fts_symbols MATCH ?")
            .all(`path : "${byPath.replaceAll('"', '""')}"`)
    ) as { r: number; id: string }[];
    for (const r of rows) {
      const list = map.get(r.id);
      if (list) list.push(r.r);
      else map.set(r.id, [r.r]);
    }
    ftsRowids = map;
    return map;
  };
  const ftsRemove = (id: string, p: string): void => {
    const map = rowidsOf(p);
    for (const r of map.get(id) ?? []) ftsDelete.run(r);
    map.delete(id);
  };
  const ftsUpsert = (id: string, cols: [string, string, string, string, string]): void => {
    ftsRemove(id, cols[2]);
    const r = ftsInsert.run(id, ...cols);
    rowidsOf(cols[2]).set(id, [Number(r.lastInsertRowid)]);
  };
  const oldFtsIds = (l: Layer, fileId: string): string[] =>
    (
      store.db.prepare("SELECT id FROM symbols WHERE layer = ? AND file_id = ?").all(l, fileId) as {
        id: string;
      }[]
    ).map((r) => r.id);

  const workspaceById = new Map(workspaces.map((w) => [w.id, w]));
  const EMPTY_MINHASH = new Uint32Array(64);
  const EMPTY_NEAR = new Uint32Array(0);
  const writeOne = (e: Entry): void => {
    const pf = parsed.get(e.id) as ParsedFile;
    const source = e.source as string;
    const lang = langOfPath(e.path);
    // A node the index adds has no body of its own: no hashes, and it is not exported (the macro's `pub` is not read).
    const made: ParsedSymbol[] = (scipSymbols?.get(e.id) ?? []).map((m) => ({
      id: m.id,
      fileId: e.id,
      name: m.name,
      kind: m.kind,
      exported: false,
      signature: "",
      startLine: m.startLine,
      endLine: m.endLine,
      loc: m.endLine - m.startLine + 1,
      complexity: 1,
      stmtCount: 0,
    }));
    const tH = prof ? performance.now() : 0;
    const symbols: SymbolRecord[] = [...pf.symbols, ...made].map((s) => {
      const body = recipeOnly ? undefined : pf.bodies.get(s.id);
      const h = body
        ? hashSymbol(source, body, e.path)
        : {
            exactHash: "",
            renamedHash: "",
            shapeHash: "",
            minhash: EMPTY_MINHASH,
            nearMinhash: EMPTY_NEAR,
          };
      return { ...s, lang, ...h };
    });
    pAdd("hashSymbol", prof ? performance.now() - tH : 0);
    const tEd = prof ? performance.now() : 0;
    const edges = recipeOnly
      ? (routeEdges.get(e.id) ?? [])
      : [...edgesOf(e.id), ...(routeEdges.get(e.id) ?? [])];
    if (layer === "working" && !recipeOnly) edges.push(...keptSimilarLinks(store, e.id, symbols));
    if (prof) {
      const dt = performance.now() - tEd;
      pAdd("edgesOf", dt);
      pAdd(`edges:${lang}`, dt);
    }
    const file: FileRecord = {
      id: e.id,
      path: e.path,
      lang,
      workspaceId: e.workspaceId,
      contentHash: e.contentHash as string,
      mtimeMs: Math.round(e.mtimeMs),
      deleted: false,
      ...(pf.directives && pf.directives.length > 0 ? { directives: pf.directives } : {}),
      lines: countLines(source),
    };
    // Rows of symbols this write drops. On the working layer a symbol that main still has keeps its row (main's
    // copy is still in the store); one that only the old working row had is gone for good.
    const old = rebuildFts || recipeOnly ? [] : oldFtsIds(layer, e.id);
    const tRf = prof ? performance.now() : 0;
    store.replaceFile(layer, file, symbols, edges, routeNodes.get(e.id) ?? []);
    pAdd("replaceFile", prof ? performance.now() - tRf : 0);
    if (!recipeOnly) {
      // Probe sites (spec section 9) are written for every TypeScript and Go file, recipe or not, and replaced with it.
      const ws = workspaceById.get(e.workspaceId);
      const tPr = prof ? performance.now() : 0;
      const probeProg = ws && lang === "typescript" ? parseProgram(e.path, source) : null;
      pAdd("probeParseProgram", prof ? performance.now() - tPr : 0);
      const tPs = prof ? performance.now() : 0;
      const sites = ws
        ? probeSourceFile({
            fileId: e.id,
            path: e.path,
            source,
            ws,
            parsed: pf,
            parsedOf: (id) => parsed.get(id),
            resolver,
            program: probeProg,
          })
        : [];
      // The stored nodes may hold old lines: the sites this run's own pass covers are left out until the adapters run.
      const covered = adaptersDeferred ? coveredSites(sites, routes.nodes, routes.edges) : undefined;
      store.replaceSites(layer, repo, e.id, covered ? sites.filter((x) => !covered.has(x)) : sites);
      pAdd("probeAndReplaceSites", prof ? performance.now() - tPs : 0);
      const tFt = prof ? performance.now() : 0;
      const keep = new Set(symbols.map((s) => s.id));
      if (layer === "working" && old.length > 0) for (const id of oldFtsIds("main", e.id)) keep.add(id);
      for (const id of old) if (!keep.has(id)) ftsRemove(id, e.path);
      for (const s of symbols) {
        const nameTokens = splitIdentifier(s.name).join(" ");
        if (rebuildFts) {
          const p = prevFts.get(s.id);
          ftsInsert.run(s.id, nameTokens, p?.suggested ?? "", e.path, p?.behavior ?? "", p?.terms ?? "");
        } else {
          ftsUpsert(s.id, [nameTokens, "", e.path, "", ""]);
        }
      }
      pAdd("ftsInsert", prof ? performance.now() - tFt : 0);
    }
    written.add(e.id);
    result.files++;
    result.symbols += symbols.length;
    result.functionLike += symbols.filter((s) => FUNCTION_LIKE.has(s.kind)).length;
    result.edges += edges.length;
    if (pf.errors.length > 0) result.parseErrors.push({ file: e.path, errors: pf.errors });
  };

  for (let i = 0; i < toWrite.length; i += TX_BATCH) {
    const batch = toWrite.slice(i, i + TX_BATCH);
    store.tx(() => {
      ftsRowids = null;
      for (const e of batch) writeOne(e);
    });
    ftsRowids = null;
    await eventLoopTurn();
  }

  // The text pass of the probes (`.sql` text and schema blocks of non-source files): every file of a full run, and a
  // targeted run that names a non-source file. Rule statistics are those of this run's recipe adapter.
  const textTouched = (opts.files ?? []).some((raw) => !languageOfPath(raw.split(path.sep).join("/")));
  if (!recipeOnly) {
    p0 = prof ? performance.now() : 0;
    store.tx(() => {
      if (full || textTouched) {
        const textSites = listProbeTextFiles(root, (p) => languageOfPath(p) !== undefined).flatMap((f) =>
          probeTextFile(makeFileId(repo, f.path), workspaceForPath(workspaces, f.path).id, f.path, f.text),
        );
        store.replaceTextSites(layer, repo, textSites);
      }
      // A deferred run read a part of the repo, so its counts say nothing about the rules: the stored ones stay.
      if (!adaptersDeferred) store.replaceRuleStats(layer, repo, routes.ruleStats ?? []);
      saveTimedOutRules(store, layer, repo, routes.timedOut ?? []);
    });
    pAdd("textSites", prof ? performance.now() - p0 : 0);
  }

  store.tx(() => {
    for (const id of clearWorking) store.clearWorking(id);
    for (const id of markDeleted) {
      if (layer === "main") removeMainFile(store, id, !rebuildFts);
      else store.markDeleted("working", id);
    }

    // Importers: files we did not write whose resolved edges differ from the effective ones.
    if (recipeOnly) {
      // Recipe-only runs already wrote every file's adapter nodes and edges.
    } else if (full && layer === "working") {
      // A whole-tree working run has no edited set to start from: every file is checked.
      const eff = new Map<string, EdgeRecord[]>();
      for (const ed of store.effectiveEdges()) {
        if (ed.kind === "depends_on") continue;
        const a = eff.get(ed.fileId) ?? [];
        a.push(ed);
        eff.set(ed.fileId, a);
      }
      const effNodes = groupByFile(store.effectiveAdapterNodes());
      const effFiles = new Map(store.effectiveFiles().map((f) => [f.id, f]));
      for (const e of present) {
        if (written.has(e.id)) continue;
        const file = effFiles.get(e.id);
        if (!file) continue;
        const prevEdges = eff.get(e.id) ?? [];
        const fresh = [...edgesOf(e.id), ...(routeEdges.get(e.id) ?? []), ...similarLinks(prevEdges)];
        const freshNodes = routeNodes.get(e.id) ?? [];
        if (sameEdges(fresh, prevEdges) && sameNodes(freshNodes, effNodes.get(e.id) ?? [])) continue;
        store.replaceFile(layer, file, store.effectiveSymbols({ fileId: e.id }), fresh, freshNodes);
        written.add(e.id);
        result.edges += fresh.length;
      }
    } else if (!full) {
      // A targeted run re-resolves only the files whose edges can have changed: the importers of what was
      // written or deleted (walked on through the ones that changed, which is how a barrel passes a change on),
      // the files that carry adapter output (adapters look across files), and the files whose text names a
      // written file (an import that was waiting for it). Cost follows the edit, not the repository (#360).
      const presentById = fastTargeted ? entriesById : new Map(present.map((e) => [e.id, e]));
      const checked = new Set<string>();
      const queue = new Set<string>();
      /** Files whose imports lead to a change; the rest are queued for their adapter output only. */
      const importers = new Set<string>();
      const enqueueImporters = (ids: string[]): void => {
        for (const id of store.effectiveImporters(ids)) {
          importers.add(id);
          enqueue(id);
        }
      };
      const enqueue = (id: string): void => {
        if (!checked.has(id) && !written.has(id) && presentById.has(id)) queue.add(id);
      };
      // A file whose working row was just dropped (its content is main's again) changed back, so its importers did too.
      const changedIds = [...written, ...markDeleted, ...clearWorking];
      enqueueImporters(changedIds);
      const liveWorking = new Set<string>();
      if (fastTargeted) {
        // An existing working row may have dropped its import of a file that was just restored (so effectiveImporters
        // no longer lists it); re-check live working rows so they regain the edge and drop back to main (#40).
        for (const r of store.db
          .prepare("SELECT id FROM files WHERE layer = 'working' AND repo = ? AND deleted = 0")
          .all(repo) as { id: string }[]) {
          liveWorking.add(r.id);
          enqueue(r.id);
        }
      }
      for (const id of opts.reresolve ?? []) enqueue(makeFileId(repo, id));
      // A deferred run keeps the stored adapter output, so no other file is looked at because of it.
      if (!adaptersDeferred) for (const id of store.filesWithAdapterOutput()) enqueue(id);
      for (const id of [...routeEdges.keys(), ...routeNodes.keys()]) enqueue(id);
      if (!fastTargeted) {
        const needles = importNeedles([...written, ...clearWorking].map(pathOfFileId), workspaces);
        if (needles.length > 0) {
          for (const e of present) if (needles.some((n) => (e.source as string).includes(n))) enqueue(e.id);
        }
      }
      const scipEdgeKindSet = new Set<string>(SCIP_EDGE_KINDS);
      const changedFileSet = new Set([...written, ...markDeleted, ...clearWorking]);
      const liveChangedSyms = new Set<string>();
      if (fastTargeted) {
        for (const cid of [...written, ...clearWorking]) {
          for (const sym of store.effectiveSymbols({ fileId: cid })) liveChangedSyms.add(sym.id);
        }
      }
      while (queue.size > 0) {
        const round = [...queue];
        queue.clear();
        for (const id of round) checked.add(id);
        const eff = new Map<string, EdgeRecord[]>();
        for (const ed of store.effectiveEdgesOfFiles(round)) {
          if (ed.kind === "depends_on") continue;
          const a = eff.get(ed.fileId) ?? [];
          a.push(ed);
          eff.set(ed.fileId, a);
        }
        const effNodes = groupByFile(store.effectiveAdapterNodesOfFiles(round));
        const changed: string[] = [];
        for (const id of round) {
          const file = store.effectiveFile(id);
          if (!file) continue;
          const prevEdges = eff.get(id) ?? [];
          const own = edgesOf(id);
          const adapterEdges = adaptersDeferred
            ? prevEdges.filter((e) => {
                if (!isAdapterEdge(e)) return false;
                const f = e.dst.startsWith("sym:") ? fileIdOfSymId(e.dst) : undefined;
                return f === undefined || !changedFileSet.has(f) || liveChangedSyms.has(e.dst);
              })
            : (routeEdges.get(id) ?? []);
          let nextOwn = own;
          if (fastTargeted) {
            // The SCIP index is not read here, so `own` holds every inferred edge, also those the index ruled out. The
            // stored edges say which ones it kept: between unchanged files, only those and the SCIP edges stay.
            const prevScip = prevEdges.filter((e) => e.source === "scip");
            if (prevScip.length > 0 || (preciseActive && !importers.has(id) && !liveWorking.has(id))) {
              const key = (e: EdgeRecord): string => `${e.src}\0${e.dst}\0${e.kind}`;
              const keptScip = prevScip.filter((e) => {
                const targetFile = fileIdOfSymId(e.dst);
                return (
                  targetFile === undefined || !changedFileSet.has(targetFile) || liveChangedSyms.has(e.dst)
                );
              });
              const keptKeys = new Set(keptScip.map(key));
              const prevInferred = new Set(prevEdges.filter((e) => e.source !== "scip").map(key));
              const keptOwn = own.filter((e) => {
                if (!scipEdgeKindSet.has(e.kind)) return true;
                if (keptKeys.has(key(e))) return false;
                const tf = fileIdOfSymId(e.dst);
                return prevInferred.has(key(e)) || (tf !== undefined && changedFileSet.has(tf));
              });
              nextOwn = [...keptOwn, ...keptScip];
            }
          }
          const nextEdges = [...nextOwn, ...adapterEdges, ...similarLinks(prevEdges)].sort(
            (a, b) => cmp(a.src, b.src) || cmp(a.dst, b.dst) || cmp(a.kind, b.kind),
          );
          const freshNodes = adaptersDeferred ? (effNodes.get(id) ?? []) : (routeNodes.get(id) ?? []);
          if (sameEdges(nextEdges, prevEdges) && sameNodes(freshNodes, effNodes.get(id) ?? [])) continue;
          store.replaceFile(layer, file, store.effectiveSymbols({ fileId: id }), nextEdges, freshNodes);
          written.add(id);
          changed.push(id);
          result.edges += nextEdges.length;
        }
        enqueueImporters(changed);
      }
    }

    if (layer === "main") {
      if (full) removeStaleMain(store, repo, new Set([...existsNow, ...pkgIds]), !rebuildFts);
      // A run given `sources` is the incremental heal. The manifests on disk may hold uncommitted edits, so it does
      // not read them: it takes the committed ones when the diff holds a manifest, and leaves the rows otherwise.
      if (!opts.sources) writeDependsOn(store, root, workspaces, wsEdges);
      else if (opts.manifestRoot !== undefined) {
        const at = opts.manifestRoot;
        const committed = detectAllWorkspaces(at, config, repo);
        const edges = createLangResolver({
          root: at,
          repo,
          workspaces: committed,
          parsed: new Map(),
        }).workspaceEdges();
        writeDependsOn(store, at, committed, edges);
      }
      if (full) {
        result.edges += wsEdges.length;
        const sha = headSha(root);
        if (sha) store.setHeadSha(repo, sha);
        store.setMeta("indexed_at", new Date().toISOString());
      }
    }
  });

  if (layer === "working" && opts.files !== undefined && sources === undefined) {
    const before = pendingAdapterFiles(store, repo);
    const next =
      adaptersDeferred || newOnFastPath
        ? [...new Set([...before, ...targets])].sort()
        : before.filter((p) => pendingNew.has(p) && !targets.has(p));
    if (next.length !== before.length || adaptersDeferred || newOnFastPath)
      store.setMeta(pendingAdaptersKey(repo), JSON.stringify(next));
  }

  for (const id of [...written, ...markDeleted, ...clearWorking]) changedOut.add(id);
  const pathOf = (id: string): string => pathOfFileId(id);
  const stats = resolver.stats();
  result.specifierCounts = stats.counts;
  result.unresolved = stats.unresolved
    .filter((u) => written.has(u.fromFileId) || full)
    .map((u) => ({
      specifier: u.specifier,
      from: pathOf(u.fromFileId),
      ...(u.reason ? { reason: u.reason, alias: u.alias as string } : {}),
      ...(u.candidates ? { candidates: u.candidates } : {}),
    }));
  result.parseErrors.sort((a, b) => cmp(a.file, b.file));
  for (const [id, kept] of keptInferred) {
    if (kept === 0) continue;
    if (result.scip) result.scip.kept += kept;
    const lang = indexerLangOf(langIdByExtension(id));
    const run = result.precise?.find((r) => r.lang === lang);
    if (run) run.kept = (run.kept ?? 0) + kept;
  }
  result.ms = Math.round(performance.now() - t0);
  if (prof) {
    const line = Object.entries(pTimes)
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `${k}=${Math.round(v)}ms`)
      .join(" ");
    process.stderr.write(`profile[indexOneRepo:${repo}]: total=${result.ms}ms ${line}\n`);
  }
  return result;
}

function removeMainFile(store: Store, fileId: string, removeFts: boolean): void {
  const syms = store.db
    .prepare("SELECT id FROM symbols WHERE layer = 'main' AND file_id = ?")
    .all(fileId) as {
    id: string;
  }[];
  if (removeFts) for (const s of syms) store.fts.remove(s.id);
  store.db.prepare("DELETE FROM symbols WHERE layer = 'main' AND file_id = ?").run(fileId);
  store.db.prepare("DELETE FROM edges WHERE layer = 'main' AND file_id = ?").run(fileId);
  store.db.prepare("DELETE FROM adapter_nodes WHERE layer = 'main' AND file_id = ?").run(fileId);
  store.db.prepare("DELETE FROM recipe_sites WHERE layer = 'main' AND file_id = ?").run(fileId);
  store.db.prepare("DELETE FROM files WHERE layer = 'main' AND id = ?").run(fileId);
}

function removeStaleMain(store: Store, repo: string, keep: Set<string>, removeFts: boolean): void {
  const rows = store.db.prepare("SELECT id FROM files WHERE layer = 'main' AND repo = ?").all(repo) as {
    id: string;
  }[];
  for (const r of rows) if (!keep.has(r.id)) removeMainFile(store, r.id, removeFts);
}

/**
 * Stores each workspace's `depends_on` edges on a main-layer `files` row for its package.json
 * (`file:<dir>/package.json`, no symbols) so the effective views include them. Rows for package.json
 * files that no longer carry any edge are removed.
 */
function writeDependsOn(
  store: Store,
  root: string,
  workspaces: WorkspaceRecord[],
  edges: EdgeRecord[],
): void {
  const byFile = new Map<string, EdgeRecord[]>();
  for (const e of edges) {
    const a = byFile.get(e.fileId) ?? [];
    a.push(e);
    byFile.set(e.fileId, a);
  }
  const wsById = new Map(workspaces.map((w) => [w.id, w]));
  for (const [fileId, es] of [...byFile].sort((a, b) => cmp(a[0], b[0]))) {
    const rel = pathOfFileId(fileId);
    const { hash, mtimeMs } = readJsonHash(root, rel);
    // The manifest is the requiring workspace's: the source of its edges.
    const ws = wsById.get(es[0]?.src ?? "");
    store.replaceFile(
      "main",
      {
        id: fileId,
        path: rel,
        lang: ws?.lang ?? "typescript", // a manifest belongs to the language that found the workspace
        workspaceId: ws?.id ?? null,
        contentHash: hash,
        mtimeMs: Math.round(mtimeMs),
        deleted: false,
      },
      [],
      es,
    );
  }
}

type Json = Record<string, unknown>;

/** Sorted, timestamp-free snapshot of the effective graph (used by `codeplumb index --dump` and snapshot tests). */
export function dumpGraph(store: Store): {
  repos: { name: string }[];
  workspaces: unknown[];
  files: unknown[];
  symbols: unknown[];
  edges: unknown[];
  adapterNodes?: unknown[];
} {
  // Names only: a local path would make the dump depend on the machine.
  const repos = store.listRepos().map((r) => ({ name: r.name }));
  const wsRows = store.db.prepare("SELECT * FROM workspaces ORDER BY id").all() as Json[];
  const workspaces = wsRows.map((w) => ({
    id: w.id,
    repo: w.repo,
    name: w.name,
    dir: w.dir,
    kind: w.kind,
    frameworks: JSON.parse((w.frameworks as string) ?? "[]"),
    deps: JSON.parse((w.deps as string) ?? "[]"),
    exportsMap: JSON.parse((w.exports_map as string) ?? "null"),
  }));
  const files = store.effectiveFiles().map((f) => ({
    id: f.id,
    repo: repoOfId(f.id),
    path: f.path,
    lang: f.lang,
    workspaceId: f.workspaceId,
    contentHash: f.contentHash,
    ...(f.directives && f.directives.length > 0 ? { directives: f.directives } : {}),
  }));
  // minhash and nearMinhash (64 words per symbol each) and renamedHash (a 32-char hex string) are omitted: fully determined by the source.
  const symbols = store
    .effectiveSymbols()
    .map(({ minhash: _m, nearMinhash: _t, renamedHash: _r, ...s }) => s);
  // similar_to edges are derived (rebuilt by init/index/heal/embed from hashes and vectors), not part of the index.
  const edges = store.effectiveEdges().filter((e) => e.kind !== "similar_to");
  // Adapter nodes (routes) appear only when an adapter found some, so repositories without them dump as before.
  const adapterNodes = store.effectiveAdapterNodes();
  return { repos, workspaces, files, symbols, edges, ...(adapterNodes.length > 0 ? { adapterNodes } : {}) };
}
