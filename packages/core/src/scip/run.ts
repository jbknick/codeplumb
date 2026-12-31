import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { planCsharp } from "./plan-csharp.js";
import { planGo } from "./plan-go.js";
import { planRust } from "./plan-rust.js";
import { planTypescript } from "./plan-ts.js";

/** The languages with a SCIP indexer, in the order they run: TypeScript first, then the packs in `PACKS` order. */
export const INDEXER_LANGS = ["ts", "go", "java", "python", "csharp", "rust"] as const;
export type IndexerLang = (typeof INDEXER_LANGS)[number];

/** Default time one indexer may run (spec section 11). */
export const DEFAULT_INDEXER_TIMEOUT_MS = 600_000;

/** The `--max-old-space-size` (MB) of scip-typescript when `precise.maxHeapMb` is unset: half the machine's memory, 4096 to 16384. */
export function defaultHeapMb(totalMemBytes: number = os.totalmem()): number {
  return Math.min(Math.max(4096, Math.floor(totalMemBytes / (2 * 1024 * 1024))), 16384);
}

/**
 * `NODE_OPTIONS` of the TypeScript indexer: the parent's value plus a heap limit. When `override` is true (explicit
 * `precise.maxHeapMb`), replaces any existing `--max-old-space-size` from the parent environment; otherwise keeps the
 * parent's existing heap limit.
 */
export function nodeOptionsWithHeap(parent: string | undefined, heapMb: number, override = false): string {
  if (!override && parent?.includes("--max-old-space-size")) return parent;
  const cleaned = parent
    ? parent
        .replace(/--max-old-space-size(?:=\S+|\s+\S+)/g, "")
        .replace(/\s+/g, " ")
        .trim()
    : "";
  return [cleaned, `--max-old-space-size=${heapMb}`].filter(Boolean).join(" ");
}

/**
 * Shards of a language that run at the same time when `precise.concurrency` is unset: 1. One rust-analyzer pass of
 * nushell peaks at about 5.6 GB, and four at once on an 18 GB machine all hit the 600 s timeout where one at a time
 * finishes (#394).
 */
export function defaultConcurrency(): number {
  return 1;
}

export interface PreciseRun {
  lang: string;
  status: "ok" | "partial" | "missing" | "failed";
  ms: number;
  /** How many shards of the language produced an index and how many failed (absent for `missing`). */
  shards?: { ok: number; failed: number };
  /** Inferred edges of this language's files kept because the index did not resolve them (absent when none). */
  kept?: number;
}

/** One child process of an indexer (spec section 11). */
export interface Shard {
  /** Matches `[a-z0-9-]+`; names the index file when the language has several shards. */
  id: string;
  cwd: string;
  args: string[];
  env?: Record<string, string>;
  /** How many indexed files the shard covers, when the plan knows. */
  files?: number;
}

export interface PlanContext {
  root: string;
  repo: string;
  dataDir: string;
  /** The indexed files of the language, as paths relative to the repo root. */
  files: readonly string[];
  /** The roots of the workspace packages, relative to the repo root. */
  packages: readonly string[];
  config: {
    timeoutMs: number;
    maxHeapMb?: number;
    concurrency: number;
    shardFiles?: number;
    goos?: readonly string[];
  };
  /** CodePlumb's own temporary folder for this run (`<dataDir>/scip/<repo>/.<lang>.tmp`). */
  tmpDir: string;
  /** The file the shard with this id must write (inside `tmpDir`; the name ends in `.scip`, as scip-java requires). */
  out(id: string): string;
}

interface IndexerSpec {
  binary: string;
  plan(c: PlanContext): Shard[];
}

const SHARD_ID = /^[a-z0-9-]+$/;

/** The indexer of each language, run with the repo root as cwd (spec section 11). Clojure has none: its precise edges come from clj-kondo (`kondo.ts`). */
export const INDEXERS: Record<IndexerLang, IndexerSpec> = {
  ts: {
    binary: "scip-typescript",
    plan: (c) => planTypescript(c, c.config.shardFiles),
  },
  go: { binary: "scip-go", plan: (c) => planGo(c, c.config.goos) },
  java: { binary: "scip-java", plan: (c) => [one(c, ["index", "--output", c.out("main")])] },
  python: {
    binary: "scip-python",
    plan: (c) => [one(c, ["index", ".", "--project-name", c.repo, "--output", c.out("main")])],
  },
  rust: { binary: "rust-analyzer", plan: planRust },
  csharp: { binary: "scip-dotnet", plan: planCsharp },
};

function one(c: PlanContext, args: string[]): Shard {
  return { id: "main", cwd: c.root, args };
}

/** The indexer language of a language id of the index (`typescript` is `ts`), or undefined when there is none (Clojure, which runs `kondo.ts` instead). */
export function indexerLangOf(lang: string): IndexerLang | undefined {
  const key = lang === "typescript" ? "ts" : lang;
  return (INDEXER_LANGS as readonly string[]).includes(key) ? (key as IndexerLang) : undefined;
}

/** Where the indexes of a repo live: `<dataDir>/scip/<repo>/<lang>.scip`. */
export function scipDirOf(dataDir: string, repo: string): string {
  return path.join(dataDir, "scip", repo);
}

/** Orders by name without `.scip`, so `go.main.scip` precedes `go.main-windows.scip` (plain sorting puts `-` before `.`) and the host pass stays authoritative. */
function byStem(a: string, b: string): number {
  const x = a.slice(0, -".scip".length);
  const y = b.slice(0, -".scip".length);
  return x < y ? -1 : x > y ? 1 : 0;
}

/** The indexes already in the data directory of a repo (what a working-layer or targeted run reads), sorted. */
export function existingScipFiles(dataDir: string, repo: string): string[] {
  const dir = scipDirOf(dataDir, repo);
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".scip"))
      .sort(byStem)
      .map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

type Outcome = { kind: "ok" } | { kind: "missing" } | { kind: "failed"; reason: string; tail?: Buffer };

/** How much of the end of an indexer's stderr (or, when that is empty, its stdout) is kept (spec section 11). */
export const STDERR_TAIL_BYTES = 4096;

const OUT_OF_MEMORY = /heap out of memory|OutOfMemoryError|Killed/;

/** The reason of a failed run: `out of memory` when the stderr tail says so, else the plain reason. */
function classify(reason: string, tail: Buffer): string {
  return OUT_OF_MEMORY.test(tail.toString("utf8")) ? "out of memory" : reason;
}

function runOne(
  binary: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  output: string,
  env: NodeJS.ProcessEnv,
): Promise<Outcome> {
  return new Promise((resolve) => {
    let settled = false;
    let errTail: Buffer = Buffer.alloc(0);
    let outTail: Buffer = Buffer.alloc(0);
    // Maven prints its errors on stdout, so a failed build with an empty stderr keeps the end of stdout instead.
    const fail = (reason: string): void => {
      const tail = errTail.length > 0 ? errTail : outTail;
      done({ kind: "failed", reason: classify(reason, tail), tail });
    };
    const done = (o: Outcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(o);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(binary, args, {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        detached: true,
      });
    } catch (err) {
      done((err as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "missing" } : failed(err));
      return;
    }
    child.stdout?.on("data", (chunk: Buffer) => {
      outTail = Buffer.concat([outTail, chunk]).subarray(-STDERR_TAIL_BYTES);
    });
    child.stdout?.on("error", () => {
      // best effort
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      errTail = Buffer.concat([errTail, chunk]).subarray(-STDERR_TAIL_BYTES);
    });
    child.stderr?.on("error", () => {
      // best effort
    });
    const timer = setTimeout(() => {
      try {
        // The indexer's own children (a build tool) go with it.
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
      fail(`timeout after ${timeoutMs} ms`);
    }, timeoutMs);
    child.on("error", (err) => {
      done((err as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "missing" } : failed(err));
    });
    child.on("close", (code, signal) => {
      if (code === 0) {
        done(fs.existsSync(output) ? { kind: "ok" } : { kind: "failed", reason: "wrote no index" });
      } else {
        fail(signal ? `signal ${signal}` : `exit ${code}`);
      }
    });
  });
}

const failed = (err: unknown): Outcome => ({
  kind: "failed",
  reason: err instanceof Error ? err.message : String(err),
});

export interface RunIndexersOptions {
  root: string;
  repo: string;
  dataDir: string;
  /** Indexer languages that have at least one indexed file. */
  langs: ReadonlySet<IndexerLang>;
  /** The indexed files of each language, relative to the repo root (given to the plan). */
  files?: ReadonlyMap<IndexerLang, readonly string[]>;
  /** The roots of the workspace packages, relative to the repo root (given to the plan). */
  packages?: readonly string[];
  timeoutMs?: number;
  /** Heap limit in MB of the TypeScript indexer (`precise.maxHeapMb`); default from the machine's memory. */
  maxHeapMb?: number;
  /** Shards of a language that run at once (`precise.concurrency`); default from cores and memory. */
  concurrency?: number;
  /** Files of one scip-typescript program (`precise.shardFiles`); default 4,000. */
  shardFiles?: number;
  /** Extra scip-go passes for other operating systems (`precise.goos`); default none. */
  goos?: readonly string[];
  env?: NodeJS.ProcessEnv;
  /** One line per problem, once per process (the caller prints it). */
  warn: (line: string) => void;
}

interface ShardResult {
  shard: Shard;
  out: string;
  outcome: Outcome;
}

/** Runs `tasks` with at most `limit` at a time; results keep the order of `tasks`. */
async function pool<T>(tasks: (() => Promise<T>)[], limit: number): Promise<T[]> {
  const results: T[] = new Array(tasks.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < tasks.length) {
      const i = next++;
      results[i] = await (tasks[i] as () => Promise<T>)();
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), tasks.length) }, worker));
  return results;
}

/** Removes `<lang>.scip`, `<lang>.<id>.scip` and the matching logs of an earlier run. */
function removeStale(dir: string, lang: string): void {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) {
    if (n.startsWith(`${lang}.`) && (n.endsWith(".scip") || n.endsWith(".log"))) {
      fs.rmSync(path.join(dir, n), { force: true });
    }
  }
}

/**
 * Runs the SCIP indexer of every language present, one language at a time (spec section 11), with the repo as cwd and
 * the output in the data directory (written under a temporary folder and renamed on success). A language is planned as
 * one or more shards (child processes) that run with bounded concurrency, each with its own timeout. Never throws: a
 * missing, failing or timed-out shard is a line through `warn` and a status, and its files keep inferred edges.
 */
export async function runIndexers(
  opts: RunIndexersOptions,
): Promise<{ runs: PreciseRun[]; files: string[] }> {
  const env = opts.env ?? process.env;
  const dir = scipDirOf(opts.dataDir, opts.repo);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_INDEXER_TIMEOUT_MS;
  const concurrency = Math.max(1, opts.concurrency ?? defaultConcurrency());
  const runs: PreciseRun[] = [];
  const files: string[] = [];
  for (const lang of INDEXER_LANGS) {
    if (!opts.langs.has(lang)) continue;
    const spec = INDEXERS[lang];
    const binary = env[`CODEPLUMB_SCIP_${lang.toUpperCase()}`] || spec.binary;
    // scip-java refuses an output name that does not end in `.scip`, so the temporary file has that name in a folder of its own.
    const tmpDir = path.join(dir, `.${lang}.tmp`);
    const t0 = performance.now();
    let results: ShardResult[] = [];
    let planError: Outcome | undefined;
    try {
      fs.mkdirSync(tmpDir, { recursive: true });
      const shards = spec.plan({
        root: opts.root,
        repo: opts.repo,
        dataDir: opts.dataDir,
        files: opts.files?.get(lang) ?? [],
        packages: opts.packages ?? [],
        config: {
          timeoutMs,
          maxHeapMb: opts.maxHeapMb,
          concurrency,
          shardFiles: opts.shardFiles,
          goos: opts.goos,
        },
        tmpDir,
        out: (id) => path.join(tmpDir, id, `${lang}.scip`),
      });
      const ids = new Set<string>();
      for (const s of shards) {
        if (!SHARD_ID.test(s.id) || ids.has(s.id)) throw new Error(`invalid shard id ${s.id}`);
        ids.add(s.id);
      }
      const base: NodeJS.ProcessEnv =
        lang === "ts"
          ? {
              ...process.env,
              NODE_OPTIONS: nodeOptionsWithHeap(
                env.NODE_OPTIONS,
                opts.maxHeapMb ?? defaultHeapMb(),
                opts.maxHeapMb !== undefined,
              ),
            }
          : lang === "csharp" && process.env.DOTNET_ROLL_FORWARD === undefined
            ? { ...process.env, DOTNET_ROLL_FORWARD: "Major" }
            : lang === "rust" && process.env.CARGO_TARGET_DIR === undefined
              ? // rust-analyzer runs cargo, which would create `target/` in the repo; keep it in our temporary folder.
                { ...process.env, CARGO_TARGET_DIR: path.join(tmpDir, "cargo-target") }
              : { ...process.env };
      const runShards = async (list: Shard[]): Promise<ShardResult[]> =>
        pool(
          list.map((shard) => async (): Promise<ShardResult> => {
            const out = path.join(tmpDir, shard.id, `${lang}.scip`);
            let outcome: Outcome;
            try {
              fs.mkdirSync(path.dirname(out), { recursive: true });
              fs.rmSync(out, { force: true });
              outcome = await runOne(binary, shard.args, shard.cwd, timeoutMs, out, {
                ...base,
                ...shard.env,
              });
            } catch (err) {
              outcome = failed(err);
            }
            return { shard, out, outcome };
          }),
          concurrency,
        );
      results = await runShards(shards);
      // If a single-shard TypeScript run runs out of memory on a mid-size/large repo, retry automatically in shards.
      const tsFiles = opts.files?.get(lang) ?? [];
      if (
        lang === "ts" &&
        opts.shardFiles === undefined &&
        shards.length === 1 &&
        tsFiles.length > 150 &&
        results[0]?.outcome.kind === "failed" &&
        results[0].outcome.reason === "out of memory"
      ) {
        const retryLimit = Math.max(150, Math.ceil(tsFiles.length / 6));
        opts.warn(
          `codeplumb: ${spec.binary} ran out of memory on ${tsFiles.length} files; retrying sharded (${retryLimit} files/shard)`,
        );
        const retryShards = spec.plan({
          root: opts.root,
          repo: opts.repo,
          dataDir: opts.dataDir,
          files: tsFiles,
          packages: opts.packages ?? [],
          config: {
            timeoutMs,
            maxHeapMb: opts.maxHeapMb,
            concurrency,
            shardFiles: retryLimit,
            goos: opts.goos,
          },
          tmpDir,
          out: (id) => path.join(tmpDir, id, `${lang}.scip`),
        });
        if (retryShards.length > 1) {
          results = await runShards(retryShards);
        }
      }
    } catch (err) {
      planError = failed(err);
    }
    const ms = () => Math.round(performance.now() - t0);
    if (planError || results.length === 0) {
      runs.push({ lang, status: "failed", ms: ms(), shards: { ok: 0, failed: 0 } });
      const reason = planError?.kind === "failed" ? planError.reason : "no shards planned";
      opts.warn(`codeplumb: ${spec.binary} failed (${reason}); ${lang} keeps inferred edges`);
    } else {
      const oks = results.filter((r) => r.outcome.kind === "ok");
      const several = results.length > 1;
      const renameFailed = new Set<string>();
      const nameOf = (r: ShardResult): string => (several ? `${lang}.${r.shard.id}` : lang);
      try {
        // The earlier indexes of the language go only when this run produced at least one.
        if (oks.length > 0) removeStale(dir, lang);
      } catch {
        // best effort
      }
      for (const r of results) {
        // Each shard on its own: one that cannot be renamed is failed, the others still land.
        try {
          if (r.outcome.kind === "ok") {
            const target = path.join(dir, `${nameOf(r)}.scip`);
            fs.renameSync(r.out, target);
            files.push(target);
          } else if (r.outcome.kind === "failed") {
            fs.writeFileSync(path.join(dir, `${nameOf(r)}.log`), r.outcome.tail ?? "");
          }
        } catch {
          if (r.outcome.kind === "ok") renameFailed.add(r.shard.id);
        }
      }
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // best effort
      }
      const allMissing = results.every((r) => r.outcome.kind === "missing");
      if (allMissing) {
        runs.push({ lang, status: "missing", ms: ms() });
        opts.warn(`codeplumb: ${spec.binary} not found; ${lang} keeps inferred edges`);
      } else {
        const failedCount = results.length - oks.length + renameFailed.size;
        const status = failedCount === 0 ? "ok" : oks.length > renameFailed.size ? "partial" : "failed";
        runs.push({
          lang,
          status,
          ms: ms(),
          shards: { ok: oks.length - renameFailed.size, failed: failedCount },
        });
        for (const r of results) {
          if (r.outcome.kind === "ok") continue;
          const what = several ? `${lang} shard ${r.shard.id}` : lang;
          if (r.outcome.kind === "missing") {
            opts.warn(`codeplumb: ${spec.binary} not found; ${what} keeps inferred edges`);
            continue;
          }
          const hint =
            r.outcome.reason === "out of memory" && lang === "ts"
              ? " Set precise.maxHeapMb to raise the limit."
              : "";
          opts.warn(
            `codeplumb: ${spec.binary} failed (${r.outcome.reason}); ${what} keeps inferred edges (log: ${path.join(dir, `${nameOf(r)}.log`)})${hint}`,
          );
        }
      }
      continue;
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
  runs.sort((a, b) => (a.lang < b.lang ? -1 : a.lang > b.lang ? 1 : 0));
  return { runs, files };
}
