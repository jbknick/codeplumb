import { isSymId, pathOfId } from "../ids.js";
import type { Store } from "../store/index.js";
import type { EdgeKind } from "../types.js";
import { isTestFile } from "./blame.js";
import { OriginError, OriginGitError, runGit } from "./git.js";

/** A function-like symbol whose history is read: a fix target (hop 0) or a node of its dependency closure. */
export interface HistoryNode {
  /** Store id (`sym:<repo>:<path>#<name>`). */
  id: string;
  name: string;
  /** Repo-relative path: at the base commit for a target, at the indexed commit for a closure node. */
  path: string;
  /** First line of the symbol's range (1-based). */
  start: number;
  /** Last line of the symbol's range. */
  end: number;
  /** 0 for a target; 1 to 3 steps along outgoing edges for a closure node. */
  hop: number;
}

/** One commit of a history, as `git log` prints it. */
export interface HistoryCommit {
  sha: string;
  /** Committer time, seconds since the epoch. */
  at: number;
  subject: string;
}

/** The commits that touched one node or file; `null` when the call was skipped (time limit or a failed call). */
export interface HistoryResult<T> {
  item: T;
  commits: HistoryCommit[] | null;
  /** Set when the call was skipped because git failed (not for a timeout, the deadline or too much output): its stderr. */
  failure?: string;
}

/** The stderr of the first history call that failed, when every call that was made failed (none timed out or was cut); else `undefined`. */
export function allFailed(results: readonly HistoryResult<unknown>[]): string | undefined {
  if (results.length === 0 || results.some((r) => r.failure === undefined)) return undefined;
  return results[0]?.failure;
}

/** The edge kinds followed from a target to what it depends on. */
export const CLOSURE_EDGE_KINDS: readonly EdgeKind[] = [
  "calls",
  "references_type",
  "renders",
  "uses_hook",
  "extends",
  "implements",
];
/** Furthest hop the closure follows. */
export const MAX_CLOSURE_HOP = 3;
/** Most nodes the closure keeps, targets included. */
export const MAX_CLOSURE_NODES = 60;
/** Concurrent git calls. */
export const POOL_SIZE = 4;
/** Longest one git call may run, in milliseconds. */
export const CALL_TIMEOUT_MS = 30_000;
/** Default time the history phase may take, in seconds. */
export const DEFAULT_MAX_SECONDS = 120;
/** Most commits read for a file. */
export const FILE_LOG_LIMIT = 50;

const FUNCTION_LIKE = new Set(["function", "method", "component", "hook"]);
const MAX_ID = 500;
const MAX_PATH = 500;
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export interface Closure {
  /** The nodes reached from the targets, not the targets themselves, ordered by (hop, id). */
  nodes: HistoryNode[];
  /** How many edges brought a node into the closure, and how many of those came from a compiler-grade index. */
  edgesUsed: number;
  edgesPrecise: number;
  /** Nodes left out because their id or path is longer than the report allows, or because their file has uncommitted edits. */
  dropped: number;
}

/**
 * The outgoing dependency closure of `targets`, read from the index in `store`: breadth first over the edges of
 * `CLOSURE_EDGE_KINDS`, keeping function-like symbols outside test files, up to hop 3 and 60 nodes counting the
 * targets. Nodes are taken hop by hop in id order, so the cap cuts the highest ids of the deepest hop; a node reached
 * from several targets, or by several paths, is kept once at its lowest hop; a node that is a target stays a target.
 * Deterministic: the result depends only on the ids and the index. All the edges are read with one store query.
 */
export function dependencyClosure(
  store: Store,
  targets: readonly { id: string }[],
  /** Paths whose nodes are left out (files with uncommitted edits: their ranges are not those of the indexed commit). */
  skipPaths: ReadonlySet<string> = new Set(),
): Closure {
  const bySrc = new Map<string, { dst: string; precise: boolean }[]>();
  for (const e of store.effectiveEdges({ kind: [...CLOSURE_EDGE_KINDS] })) {
    if (e.src === e.dst || !isSymId(e.dst)) continue;
    const list = bySrc.get(e.src);
    const entry = { dst: e.dst, precise: e.source === "scip" };
    if (list === undefined) bySrc.set(e.src, [entry]);
    else list.push(entry);
  }
  const seen = new Set(targets.map((t) => t.id));
  let frontier = [...seen].sort(cmp);
  const nodes: HistoryNode[] = [];
  let edgesUsed = 0;
  let edgesPrecise = 0;
  let dropped = 0;
  for (let hop = 1; hop <= MAX_CLOSURE_HOP && seen.size < MAX_CLOSURE_NODES; hop++) {
    // The first edge that reaches a node (sources in id order) is the one counted for it.
    const found = new Map<string, boolean>();
    for (const src of frontier)
      for (const e of bySrc.get(src) ?? []) {
        if (seen.has(e.dst) || found.has(e.dst)) continue;
        found.set(e.dst, e.precise);
      }
    const next: string[] = [];
    for (const id of [...found.keys()].sort(cmp)) {
      if (seen.size >= MAX_CLOSURE_NODES) break;
      const sym = store.getSymbol(id);
      const path = pathOfId(id);
      if (sym === undefined || path === undefined || !FUNCTION_LIKE.has(sym.kind) || isTestFile(path))
        continue;
      if (id.length > MAX_ID || path.length > MAX_PATH || skipPaths.has(path)) {
        dropped += 1;
        continue;
      }
      seen.add(id);
      next.push(id);
      nodes.push({ id, name: sym.name, path, start: sym.startLine, end: sym.endLine, hop });
      edgesUsed += 1;
      if (found.get(id) === true) edgesPrecise += 1;
    }
    frontier = next;
  }
  return { nodes, edgesUsed, edgesPrecise, dropped };
}

/** What the history phase may spend; the defaults are the contract, the rest exist so tests can force each limit. */
export interface BudgetOptions {
  /** The time the whole phase may take, counted from `startBudget`. Default 120. */
  maxSeconds?: number;
  poolSize?: number;
  callTimeoutMs?: number;
  runGit?: typeof runGit;
}

export interface Budget {
  readonly deadline: number;
  readonly poolSize: number;
  readonly callTimeoutMs: number;
  readonly runGit: typeof runGit;
}

/** Starts the clock of the history phase. The time is only compared with the deadline, never written to a report. */
export function startBudget(opts: BudgetOptions = {}): Budget {
  return {
    deadline: performance.now() + (opts.maxSeconds ?? DEFAULT_MAX_SECONDS) * 1000,
    poolSize: Math.max(1, Math.floor(opts.poolSize ?? POOL_SIZE)),
    callTimeoutMs: opts.callTimeoutMs ?? CALL_TIMEOUT_MS,
    runGit: opts.runGit ?? runGit,
  };
}

const TIMED_OUT = Symbol("timed out");

/**
 * One git call under the budget. Resolves with its stdout, or `null` when it is skipped: the deadline had passed
 * before it started, it ran out of time (the shorter of the call timeout and what is left of the deadline), it
 * printed too much, or git failed (for example a line range that does not exist at that commit; the failure is
 * returned so the caller can tell a run where every call failed). Any other error
 * propagates.
 */
type Guarded = string | null | { failure: string };

async function guarded(budget: Budget, cwd: string, args: readonly string[]): Promise<Guarded> {
  const left = budget.deadline - performance.now();
  if (left <= 0) return null;
  const timeoutMs = Math.max(1, Math.ceil(Math.min(budget.callTimeoutMs, left)));
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(TIMED_OUT);
    }, timeoutMs);
  });
  const call = budget.runGit(cwd, args, { timeoutMs, signal: controller.signal });
  call.catch(() => undefined); // a call that lost the race must not become an unhandled rejection
  try {
    const out = await Promise.race([call, timeout]);
    return out === TIMED_OUT ? null : out;
  } catch (err) {
    if (err instanceof OriginGitError && err.code === "git_failed") return { failure: err.stderr };
    if (err instanceof OriginGitError || (err instanceof OriginError && err.code === "git_output_too_large"))
      return null;
    if (controller.signal.aborted) return null;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs every git call of `work` through a pool of `budget.poolSize`. The answers come back in the order of `work`, never
 * in the order the calls finished, so the same work gives the same result for any pool size or scheduling.
 */
async function runPool(
  budget: Budget,
  cwd: string,
  work: readonly (readonly string[])[],
): Promise<Guarded[]> {
  const out: Guarded[] = new Array(work.length).fill(null);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= work.length) return;
      out[i] = await guarded(budget, cwd, work[i] as readonly string[]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(budget.poolSize, work.length) }, worker));
  return out;
}

const FORMAT = "--format=%H%x09%ct%x09%s";
const SHA = /^[0-9a-f]{40}$/;

/** Parses `git log --format=%H%x09%ct%x09%s` output. */
export function parseLog(raw: string): HistoryCommit[] {
  const out: HistoryCommit[] = [];
  for (const line of raw.split("\n")) {
    const a = line.indexOf("\t");
    const b = line.indexOf("\t", a + 1);
    if (a < 0 || b < 0) continue;
    const sha = line.slice(0, a);
    const at = Number(line.slice(a + 1, b));
    if (!SHA.test(sha) || !Number.isInteger(at)) continue;
    out.push({ sha, at, subject: line.slice(b + 1) });
  }
  return out;
}

/** The commits of `base..indexed`, as a set: the fix and whatever came after the base, which no cause can be. */
async function commitsAfter(cwd: string, base: string, indexed: string): Promise<Set<string>> {
  const raw = await runGit(cwd, ["rev-list", `${base}..${indexed}`, "--"]);
  return new Set(raw.split("\n").filter((l) => l !== ""));
}

export interface FunctionHistoryInput {
  cwd: string;
  /** The merge base of the fix; targets are read here. */
  base: string;
  /** The commit the store was indexed at (X); closure nodes are read here. */
  indexed: string;
  targets: readonly HistoryNode[];
  closure: readonly HistoryNode[];
}

/**
 * `git log -L start,end:path` for every node: targets (hop 0) at `base` over their base-side ranges, closure nodes at
 * `indexed` over the ranges of the index, minus the commits of `base..indexed`. Results are in the order of the work
 * list (targets as given, then closure nodes by hop and id). A node whose call was skipped has `commits: null`.
 */
export async function functionHistory(
  budget: Budget,
  input: FunctionHistoryInput,
): Promise<HistoryResult<HistoryNode>[]> {
  const items = [...input.targets, ...input.closure];
  if (items.length === 0) return [];
  const work = items.map((n) => [
    "log",
    "-L",
    `${n.start},${n.end}:${n.path}`,
    "--no-patch",
    FORMAT,
    n.hop === 0 ? input.base : input.indexed,
  ]);
  const [outputs, drop] = await Promise.all([
    runPool(budget, input.cwd, work),
    input.closure.length > 0 ? commitsAfter(input.cwd, input.base, input.indexed) : new Set<string>(),
  ]);
  return items.map((item, i) => {
    const raw = outputs[i] as Guarded;
    if (typeof raw === "object" && raw !== null) return { item, commits: null, failure: raw.failure };
    if (raw === null) return { item, commits: null };
    const commits = parseLog(raw);
    return { item, commits: item.hop === 0 ? commits : commits.filter((c) => !drop.has(c.sha)) };
  });
}

/**
 * `git log --follow -n 50` at `base` for each file, in the order given. Used when the fix changed no function. A file
 * whose call was skipped has `commits: null`.
 */
export async function fileHistory(
  budget: Budget,
  cwd: string,
  base: string,
  files: readonly string[],
): Promise<HistoryResult<string>[]> {
  const work = files.map((f) => [
    "log",
    "--follow",
    "-n",
    String(FILE_LOG_LIMIT),
    "--no-patch",
    FORMAT,
    base,
    "--",
    f,
  ]);
  const outputs = await runPool(budget, cwd, work);
  return files.map((item, i) => {
    const raw = outputs[i] as Guarded;
    if (typeof raw === "object" && raw !== null) return { item, commits: null, failure: raw.failure };
    return { item, commits: raw === null ? null : parseLog(raw) };
  });
}
