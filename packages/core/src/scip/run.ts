import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** The languages with a SCIP indexer, in the order they run: TypeScript first, then the packs in `PACKS` order. */
export const INDEXER_LANGS = ["ts", "go", "java", "python", "csharp", "rust"] as const;
export type IndexerLang = (typeof INDEXER_LANGS)[number];

/** Default time one indexer may run (spec section 11). */
export const DEFAULT_INDEXER_TIMEOUT_MS = 600_000;

/** The `--max-old-space-size` (MB) of scip-typescript when `precise.maxHeapMb` is unset: half the machine's memory, 4096 to 16384. */
export function defaultHeapMb(totalMemBytes: number = os.totalmem()): number {
  return Math.min(Math.max(4096, Math.floor(totalMemBytes / (2 * 1024 * 1024))), 16384);
}

/** `NODE_OPTIONS` of the TypeScript indexer: the parent's value plus a heap limit, unless the parent already sets one. */
export function nodeOptionsWithHeap(parent: string | undefined, heapMb: number): string {
  if (parent?.includes("--max-old-space-size")) return parent;
  return [parent, `--max-old-space-size=${heapMb}`].filter(Boolean).join(" ");
}

export interface PreciseRun {
  lang: string;
  status: "ok" | "missing" | "failed";
  ms: number;
}

interface IndexerContext {
  root: string;
  repo: string;
  out: string;
  /** CodePlumb's own temporary folder for this run (`<dataDir>/scip/<repo>/.<lang>.tmp`). */
  tmpDir: string;
}

interface IndexerSpec {
  binary: string;
  args: (c: IndexerContext) => string[];
}

/** The indexer of each language, run with the repo root as cwd (spec section 11). Clojure has none. */
export const INDEXERS: Record<IndexerLang, IndexerSpec> = {
  ts: {
    binary: "scip-typescript",
    args: (c) => {
      if (fs.existsSync(path.join(c.root, "tsconfig.json"))) return ["index", "--output", c.out];
      // No root tsconfig.json: write one into CodePlumb's own folder, never into the tree.
      const file = path.join(c.tmpDir, "tsconfig.json");
      const config = {
        compilerOptions: { allowJs: true, jsx: "preserve", noEmit: true, skipLibCheck: true },
        include: [`${c.root}/**/*`],
        exclude: [`${c.root}/**/node_modules`, `${c.root}/**/dist`],
      };
      fs.mkdirSync(c.tmpDir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify(config));
      return ["index", file, "--output", c.out];
    },
  },
  go: { binary: "scip-go", args: (c) => ["index", "--output", c.out] },
  java: { binary: "scip-java", args: (c) => ["index", "--output", c.out] },
  python: {
    binary: "scip-python",
    args: (c) => ["index", ".", "--project-name", c.repo, "--output", c.out],
  },
  rust: { binary: "rust-analyzer", args: (c) => ["scip", ".", "--output", c.out] },
  csharp: { binary: "scip-dotnet", args: (c) => ["index", "--output", c.out] },
};

/** The indexer language of a language id of the index (`typescript` is `ts`), or undefined when there is none (Clojure). */
export function indexerLangOf(lang: string): IndexerLang | undefined {
  const key = lang === "typescript" ? "ts" : lang;
  return (INDEXER_LANGS as readonly string[]).includes(key) ? (key as IndexerLang) : undefined;
}

/** Where the indexes of a repo live: `<dataDir>/scip/<repo>/<lang>.scip`. */
export function scipDirOf(dataDir: string, repo: string): string {
  return path.join(dataDir, "scip", repo);
}

/** The indexes already in the data directory of a repo (what a working-layer or targeted run reads), sorted. */
export function existingScipFiles(dataDir: string, repo: string): string[] {
  const dir = scipDirOf(dataDir, repo);
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".scip"))
      .sort()
      .map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

type Outcome = { kind: "ok" } | { kind: "missing" } | { kind: "failed"; reason: string; tail?: Buffer };

/** How much of the end of an indexer's stderr is kept (spec section 11). */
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
    let tail: Buffer = Buffer.alloc(0);
    const fail = (reason: string): void => {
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
        stdio: ["ignore", "ignore", "pipe"],
        shell: false,
        detached: true,
      });
    } catch (err) {
      done((err as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "missing" } : failed(err));
      return;
    }
    child.stderr?.on("data", (chunk: Buffer) => {
      tail = Buffer.concat([tail, chunk]).subarray(-STDERR_TAIL_BYTES);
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
  timeoutMs?: number;
  /** Heap limit in MB of the TypeScript indexer (`precise.maxHeapMb`); default from the machine's memory. */
  maxHeapMb?: number;
  env?: NodeJS.ProcessEnv;
  /** One line per problem, once per process (the caller prints it). */
  warn: (line: string) => void;
}

/**
 * Runs the SCIP indexer of every language present, one at a time (spec section 11), with the repo as cwd and the output
 * in the data directory (written under a temporary folder and renamed on success). Never throws: a missing, failing or
 * timed-out indexer is a line through `warn` and a status, and its language keeps inferred edges.
 */
export async function runIndexers(
  opts: RunIndexersOptions,
): Promise<{ runs: PreciseRun[]; files: string[] }> {
  const env = opts.env ?? process.env;
  const dir = scipDirOf(opts.dataDir, opts.repo);
  const runs: PreciseRun[] = [];
  const files: string[] = [];
  for (const lang of INDEXER_LANGS) {
    if (!opts.langs.has(lang)) continue;
    const spec = INDEXERS[lang];
    const binary = env[`CODEPLUMB_SCIP_${lang.toUpperCase()}`] || spec.binary;
    const target = path.join(dir, `${lang}.scip`);
    const logPath = path.join(dir, `${lang}.log`);
    // scip-java refuses an output name that does not end in `.scip`, so the temporary file has that name in a folder of its own.
    const tmpDir = path.join(dir, `.${lang}.tmp`);
    const tmp = path.join(tmpDir, `${lang}.scip`);
    const t0 = performance.now();
    let outcome: Outcome;
    try {
      fs.mkdirSync(tmpDir, { recursive: true });
      fs.rmSync(tmp, { force: true });
      outcome = await runOne(
        binary,
        spec.args({ root: opts.root, repo: opts.repo, out: tmp, tmpDir }),
        opts.root,
        opts.timeoutMs ?? DEFAULT_INDEXER_TIMEOUT_MS,
        tmp,
        lang === "ts"
          ? {
              ...process.env,
              NODE_OPTIONS: nodeOptionsWithHeap(env.NODE_OPTIONS, opts.maxHeapMb ?? defaultHeapMb()),
            }
          : process.env,
      );
      if (outcome.kind === "ok") fs.renameSync(tmp, target);
      if (outcome.kind === "ok") fs.rmSync(logPath, { force: true });
      else if (outcome.kind === "failed") fs.writeFileSync(logPath, outcome.tail ?? "");
    } catch (err) {
      outcome = failed(err);
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // best effort
    }
    const ms = Math.round(performance.now() - t0);
    if (outcome.kind === "ok") {
      runs.push({ lang, status: "ok", ms });
      files.push(target);
    } else if (outcome.kind === "missing") {
      runs.push({ lang, status: "missing", ms });
      opts.warn(`codeplumb: ${spec.binary} not found; ${lang} keeps inferred edges`);
    } else {
      runs.push({ lang, status: "failed", ms });
      const hint =
        outcome.reason === "out of memory" && lang === "ts"
          ? " Set precise.maxHeapMb to raise the limit."
          : "";
      opts.warn(
        `codeplumb: ${spec.binary} failed (${outcome.reason}); ${lang} keeps inferred edges (log: ${logPath})${hint}`,
      );
    }
  }
  runs.sort((a, b) => (a.lang < b.lang ? -1 : a.lang > b.lang ? 1 : 0));
  return { runs, files };
}
