// pnpm eval:origin [--pair <id>] [--cache <dir>] [--save-reports <dir>] [--pairs <file>] [--max-seconds <n>] [--fresh] [--check]
//   [--min-free-gb <n>] [--no-precise]
// Replays real bug fixes and checks where the true cause lands in the ranked list of `codeplumb origin`.
// For each of the 30 pairs of evals/origin/pairs.json (a public repository, the fix pull request and the pull request
// that caused the bug): the repository is cloned in full (once per repository), the fix head is checked out, indexed
// with the built CLI (`index`, timed on its own) and `origin <base>...<head> --json --timings` is run (timed, index
// excluded). The rank of the cause is its 1-based position in likely then possible. The table lists each pair with
// the rank it should have (`expected`), then the counts: rank 1, top 2, ranks 1 to 9, any rank.
//
// Where things are, all outside this repository:
//   --cache <dir>        clones, scratch index data and the resume file (default $CODEPLUMB_ORIGIN_CACHE or
//                        ~/.cache/codeplumb-eval-origin)
//   --save-reports <dir> every report, as canonical JSON, to <dir>/<owner>__<name>-<fix pr>.json
//   CODEPLUMB_CLI        the built CLI (default plugin/dist/cli.js; run `pnpm build` first)
// The SCIP indexers (scip-typescript, scip-go) are found on PATH, as for CodePlumb itself; a repository without them is
// indexed without precise mode and its ranks may differ.
//
// Resume: each finished pair is written to <cache>/results.json; running it again skips it (and prints it from the file) unless
// --fresh. With --save-reports a finished pair whose report file is missing is run again.
// Exit 0: the table was printed. 1: a pair failed to run, or --check and a count is below the expected count. 2: invalid input.
// The script never edits the pairs, the ranking or the expected counts: a difference is a result.
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { cpus, homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";
import { InputError, readJson, repoRoot } from "./eval-lib.js";

const execFileP = promisify(execFile);

export const pairsPath = join(repoRoot, "evals/origin/pairs.json");

const sha = z.string().regex(/^[0-9a-f]{40}$/, "sha must be 40 lowercase hex characters");
const slug = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "repo must be owner/name");
const pr = z.number().int().positive();

const pairSchema = z.strictObject({
  id: z.string(),
  repo: slug,
  clone_url: z.string().startsWith("https://"),
  fix_pr: pr,
  fix_base_sha: sha,
  fix_head_sha: sha,
  cause_pr: pr,
  cause_sha: sha,
  /** The rank of the cause the ranking is expected to give; null when the cause is not among the candidates. */
  expected_rank: z.number().int().positive().nullable(),
});

const expectedSchema = z.strictObject({
  rank_1: z.number().int().min(0),
  top_2: z.number().int().min(0),
  ranks_1_to_9: z.number().int().min(0),
  any_rank: z.number().int().min(0),
});

export type Pair = z.infer<typeof pairSchema>;
export type Counts = z.infer<typeof expectedSchema>;

export const pairsFileSchema = z
  .strictObject({ v: z.literal(1), expected: expectedSchema, pairs: z.array(pairSchema).min(1) })
  .superRefine((f, ctx) => {
    const seen = new Set<string>();
    f.pairs.forEach((p, i) => {
      const path = ["pairs", i];
      if (p.id !== `${p.repo}#${p.fix_pr}`)
        ctx.addIssue({ code: "custom", message: `id must be ${p.repo}#${p.fix_pr}`, path });
      if (p.clone_url !== `https://github.com/${p.repo}.git`)
        ctx.addIssue({ code: "custom", message: `clone_url must be https://github.com/${p.repo}.git`, path });
      if (seen.has(p.id)) ctx.addIssue({ code: "custom", message: `duplicate id ${p.id}`, path });
      seen.add(p.id);
      if (p.fix_base_sha === p.fix_head_sha)
        ctx.addIssue({ code: "custom", message: "base and head are the same commit", path });
    });
    const implied = countRanks(f.pairs.map((p) => p.expected_rank));
    for (const k of Object.keys(implied) as Array<keyof Counts>)
      if (implied[k] !== f.expected[k])
        ctx.addIssue({
          code: "custom",
          message: `expected.${k} is ${f.expected[k]} but the expected ranks give ${implied[k]}`,
          path: ["expected", k],
        });
  });

export const readPairs = (path = pairsPath) => readJson(path, pairsFileSchema, "pairs file");

/** The counts of a list of ranks (null for a cause that was not found). */
export function countRanks(ranks: ReadonlyArray<number | null>): Counts {
  const within = (n: number) => ranks.filter((r) => r !== null && r <= n).length;
  return { rank_1: within(1), top_2: within(2), ranks_1_to_9: within(9), any_rank: within(Number.MAX_VALUE) };
}

/** The part of a report the eval reads. */
export interface ReportLike {
  likely: Array<{ pr: number | null; sha: string }>;
  possible: Array<{ pr: number | null; sha: string }>;
}

export type Section = "likely" | "possible";

/** Where the cause of a pair is in a report: 1-based position in likely then possible, or null. */
export function locateCause(
  report: ReportLike,
  pair: Pick<Pair, "cause_pr" | "cause_sha">,
): { rank: number; section: Section } | null {
  const all: Array<[Section, ReportLike["likely"][number]]> = [
    ...report.likely.map((c) => ["likely", c] as [Section, (typeof report.likely)[number]]),
    ...report.possible.map((c) => ["possible", c] as [Section, (typeof report.possible)[number]]),
  ];
  const i = all.findIndex(([, c]) => c.pr === pair.cause_pr || c.sha === pair.cause_sha);
  const hit = all[i];
  return hit ? { rank: i + 1, section: hit[0] } : null;
}

/** One finished pair, as kept in the resume file. */
export interface PairResult {
  id: string;
  fix_head_sha: string;
  cause_pr: number;
  rank: number | null;
  section: Section | null;
  index_seconds: number;
  report_seconds: number;
}

export interface Summary extends Counts {
  total: number;
  time_p50: number | null;
  time_p90: number | null;
  time_max: number | null;
}

/** Nearest-rank percentile of a list of numbers (p in 0 to 100); null for an empty list. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.max(0, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx] ?? null;
}

export function summarize(results: readonly PairResult[]): Summary {
  const times = results.map((r) => r.report_seconds);
  return {
    total: results.length,
    ...countRanks(results.map((r) => r.rank)),
    time_p50: percentile(times, 50),
    time_p90: percentile(times, 90),
    time_max: times.length === 0 ? null : Math.max(...times),
  };
}

const secs = (n: number | null) => (n === null ? "-" : n.toFixed(1));

/** The table and the summary, as text, for the pairs that have a result. The expected rank is shown beside every rank; a pair that differs is marked `*`. */
export function formatTable(pairs: readonly Pair[], results: readonly PairResult[]): string {
  const byId = new Map(results.map((r) => [r.id, r]));
  const rows: string[][] = [["pair", "rank", "section", "expected", "index s", "report s", ""]];
  const differences: string[] = [];
  for (const p of pairs) {
    const r = byId.get(p.id);
    if (!r) continue;
    const differs = r.rank !== p.expected_rank;
    if (differs) differences.push(`${p.id}: rank ${r.rank ?? "-"}, expected ${p.expected_rank ?? "-"}`);
    rows.push([
      p.id,
      r.rank === null ? "-" : String(r.rank),
      r.section ?? "-",
      p.expected_rank === null ? "-" : String(p.expected_rank),
      secs(r.index_seconds),
      secs(r.report_seconds),
      differs ? "*" : "",
    ]);
  }
  const widths = rows[0]?.map((_, c) => Math.max(...rows.map((row) => (row[c] ?? "").length))) ?? [];
  const line = (row: string[]) =>
    row
      .map((cell, c) => (c === 0 || c === 2 ? cell.padEnd(widths[c] ?? 0) : cell.padStart(widths[c] ?? 0)))
      .join("  ")
      .trimEnd();
  const s = summarize(results);
  const ran = pairs.filter((p) => byId.has(p.id));
  const expected = countRanks(ran.map((p) => p.expected_rank));
  const of = (n: number, e: number) => `${n} of ${s.total} (expected ${e} of ${s.total})`;
  const out = [
    line(rows[0] ?? []),
    ...rows.slice(1).map(line),
    "",
    `rank 1:        ${of(s.rank_1, expected.rank_1)}`,
    `top 2:         ${of(s.top_2, expected.top_2)}`,
    `ranks 1 to 9:  ${of(s.ranks_1_to_9, expected.ranks_1_to_9)}`,
    `any rank:      ${of(s.any_rank, expected.any_rank)}`,
    `report time:   p50 ${secs(s.time_p50)} s, p90 ${secs(s.time_p90)} s, max ${secs(s.time_max)} s (index excluded)`,
  ];
  if (s.total < pairs.length) out.push(`pairs run:     ${s.total} of ${pairs.length}`);
  out.push(differences.length === 0 ? "differences:   none" : `differences:   ${differences.length}`);
  for (const d of differences) out.push(`  ${d}`);
  return `${out.join("\n")}\n`;
}

/** True when a count is below the expected one (only the counts of a full run are compared). */
export function missesExpected(
  pairs: readonly Pair[],
  results: readonly PairResult[],
  expected: Counts,
): boolean {
  if (results.length < pairs.length) return true;
  const s = summarize(results);
  return (Object.keys(expected) as Array<keyof Counts>).some((k) => s[k] < expected[k]);
}

// ---- resume file ----

const resultSchema = z.strictObject({
  id: z.string(),
  fix_head_sha: sha,
  cause_pr: pr,
  rank: z.number().int().positive().nullable(),
  section: z.enum(["likely", "possible"]).nullable(),
  index_seconds: z.number().min(0),
  report_seconds: z.number().min(0),
});
const stateSchema = z.strictObject({ v: z.literal(1), results: z.array(resultSchema) });

export const reportFileName = (p: Pair) => `${p.repo.replace("/", "__")}-${p.fix_pr}.json`;

export function readState(path: string): PairResult[] {
  if (!existsSync(path)) return [];
  return readJson(path, stateSchema, "resume file").results;
}

export function writeState(path: string, results: readonly PairResult[]): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ v: 1, results }, null, 2)}\n`);
  renameSync(tmp, path);
}

/** The finished result of a pair that can be reused: same fix head and cause, and its report saved when asked. */
export function reusable(
  pair: Pair,
  state: readonly PairResult[],
  saveDir: string | undefined,
): PairResult | undefined {
  const r = state.find((x) => x.id === pair.id);
  if (!r || r.fix_head_sha !== pair.fix_head_sha || r.cause_pr !== pair.cause_pr) return undefined;
  if (saveDir && !existsSync(join(saveDir, reportFileName(pair)))) return undefined;
  return r;
}

/** Replaces or adds a result, keeping the order of the pairs. */
export function withResult(
  pairs: readonly Pair[],
  state: readonly PairResult[],
  result: PairResult,
): PairResult[] {
  const rest = state.filter((x) => x.id !== result.id);
  const order = new Map(pairs.map((p, i) => [p.id, i]));
  return [...rest, result].sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
}

/** True when `dir` is this repository or inside it. */
export function insideRepo(dir: string): boolean {
  const rel = relative(repoRoot, resolve(dir));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function saveReport(dir: string, pair: Pair, json: string): string {
  if (insideRepo(dir)) throw new InputError(`${resolve(dir)} is inside this repository`);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, reportFileName(pair));
  writeFileSync(file, json.endsWith("\n") ? json : `${json}\n`);
  return file;
}

// ---- running a pair ----

/** The steps that touch git, the disk and the CLI; replaced in the tests. */
export interface Steps {
  /** Clone the repository once (a full clone), fetch when the fix head is missing; check the head out. Returns the checkout dir. */
  prepare(pair: Pair): Promise<string>;
  /** `codeplumb index` in the checkout. */
  index(pair: Pair, dir: string): Promise<void>;
  /** `codeplumb origin <base>...<head> --json` in the checkout; returns the report text. */
  origin(pair: Pair, dir: string): Promise<string>;
  /** Removes the scratch index data of the pair. */
  cleanup(pair: Pair): void;
  now(): number;
  /** Free bytes on the volume of the cache. */
  freeBytes(): number;
}

export async function runPair(pair: Pair, steps: Steps, saveDir?: string): Promise<PairResult> {
  const dir = await steps.prepare(pair);
  try {
    const t0 = steps.now();
    await steps.index(pair, dir);
    const t1 = steps.now();
    const text = await steps.origin(pair, dir);
    const t2 = steps.now();
    const report = JSON.parse(text) as ReportLike;
    if (!Array.isArray(report.likely) || !Array.isArray(report.possible))
      throw new Error("the report has no likely and possible lists");
    if (saveDir) saveReport(saveDir, pair, text);
    const hit = locateCause(report, pair);
    return {
      id: pair.id,
      fix_head_sha: pair.fix_head_sha,
      cause_pr: pair.cause_pr,
      rank: hit?.rank ?? null,
      section: hit?.section ?? null,
      index_seconds: round1((t1 - t0) / 1000),
      report_seconds: round1((t2 - t1) / 1000),
    };
  } finally {
    steps.cleanup(pair);
  }
}

const GIB = 1024 ** 3;
const round1 = (n: number) => Math.round(n * 10) / 10;

export interface RunOutcome {
  results: PairResult[];
  failed: Array<{ id: string; message: string }>;
  /** Set when the run stopped before the end because free space fell under the limit. */
  stopped?: string;
}

/** Runs the given pairs one after the other; finished pairs of the state are reused, each new result is written at once. */
export async function runAll(
  pairs: readonly Pair[],
  selected: readonly Pair[],
  steps: Steps,
  opts: {
    state: PairResult[];
    saveDir?: string;
    /** Stop before a pair when fewer GiB than this are free (0 turns the check off). */
    minFreeGb?: number;
    onResult?: (state: PairResult[]) => void;
    log?: (s: string) => void;
  },
): Promise<RunOutcome> {
  let state = [...opts.state];
  const failed: RunOutcome["failed"] = [];
  const log = opts.log ?? (() => {});
  let stopped: string | undefined;
  for (const p of selected) {
    if (reusable(p, state, opts.saveDir)) {
      log(`${p.id}: done earlier, skipped`);
      continue;
    }
    const minFree = opts.minFreeGb ?? 0;
    const free = steps.freeBytes() / GIB;
    if (minFree > 0 && free < minFree) {
      stopped = `stopped before ${p.id}: ${free.toFixed(1)} GiB free, under the limit of ${minFree} GiB (--min-free-gb)`;
      log(stopped);
      break;
    }
    log(`${p.id}: running`);
    try {
      const r = await runPair(p, steps, opts.saveDir);
      state = withResult(pairs, state, r);
      opts.onResult?.(state);
      log(`${p.id}: rank ${r.rank ?? "-"}, index ${r.index_seconds} s, report ${r.report_seconds} s`);
    } catch (err) {
      const message = (err instanceof Error ? err.message : String(err)).split("\n")[0] ?? "failed";
      failed.push({ id: p.id, message });
      log(`${p.id}: failed: ${message}`);
    }
  }
  const results = selected.flatMap((p) => {
    const r = reusable(p, state, undefined);
    return r ? [r] : [];
  });
  return { results, failed, ...(stopped ? { stopped } : {}) };
}

// ---- real steps ----

const git = (cwd: string | null, ...args: string[]) =>
  execFileSync("git", cwd ? ["-C", cwd, ...args] : args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 1 << 28,
  }).trim();

export function realSteps(
  cache: string,
  cli: string,
  maxSeconds: number | undefined,
  noPrecise = false,
): Steps {
  const repoDir = (p: Pair) => join(cache, "repos", p.repo.replace("/", "__"));
  const dataDir = (p: Pair) => join(cache, "data", `${p.repo.replace("/", "__")}-${p.fix_pr}`);
  // The Go build and module caches and the temp directory of the indexers live inside the cache, so that removing
  // the cache directory removes everything the eval wrote.
  const scratch = {
    GOCACHE: join(cache, "go-build"),
    GOMODCACHE: join(cache, "go-mod"),
    TMPDIR: join(cache, "tmp"),
  };
  const env = (p: Pair) => ({ ...process.env, ...scratch, CLAUDE_PLUGIN_DATA: dataDir(p) });
  const hasCommit = (dir: string, s: string) => {
    try {
      git(dir, "cat-file", "-e", `${s}^{commit}`);
      return true;
    } catch {
      return false;
    }
  };
  return {
    async prepare(p) {
      const dir = repoDir(p);
      mkdirSync(join(cache, "repos"), { recursive: true });
      if (!existsSync(join(dir, ".git"))) {
        rmSync(dir, { recursive: true, force: true });
        git(null, "clone", "-q", "--no-checkout", p.clone_url, dir);
      }
      if (!hasCommit(dir, p.fix_head_sha)) git(dir, "fetch", "-q", "origin");
      if (git(dir, "rev-parse", "--is-shallow-repository") === "true")
        throw new Error(`${dir} is a shallow clone; remove it`);
      if (!hasCommit(dir, p.fix_head_sha)) throw new Error(`${p.fix_head_sha} is not in ${p.repo}`);
      const base = git(dir, "rev-parse", `${p.fix_head_sha}^1`);
      if (base !== p.fix_base_sha)
        throw new Error(`the first parent of the fix head is ${base}, not ${p.fix_base_sha}`);
      git(dir, "checkout", "-q", "-f", "--detach", p.fix_head_sha);
      git(dir, "clean", "-q", "-fdx");
      rmSync(dataDir(p), { recursive: true, force: true });
      mkdirSync(dataDir(p), { recursive: true });
      return dir;
    },
    async index(p, dir) {
      for (const d of Object.values(scratch)) mkdirSync(d, { recursive: true });
      await execFileP(process.execPath, [cli, "index", ...(noPrecise ? ["--no-precise"] : [])], {
        cwd: dir,
        env: env(p),
        maxBuffer: 1 << 28,
        timeout: 60 * 60 * 1000,
      });
    },
    async origin(p, dir) {
      const args = [cli, "origin", `${p.fix_base_sha}...${p.fix_head_sha}`, "--json", "--timings"];
      if (maxSeconds !== undefined) args.push("--max-seconds", String(maxSeconds));
      const { stdout } = await execFileP(process.execPath, args, {
        cwd: dir,
        env: env(p),
        maxBuffer: 1 << 28,
        timeout: 30 * 60 * 1000,
      });
      return stdout;
    },
    cleanup(p) {
      rmSync(dataDir(p), { recursive: true, force: true });
      rmSync(scratch.TMPDIR, { recursive: true, force: true });
    },
    freeBytes() {
      mkdirSync(cache, { recursive: true });
      const st = statfsSync(cache);
      return st.bavail * st.bsize;
    },
    now: () => performance.now(),
  };
}

// ---- command line ----

export interface Args {
  pair?: string;
  cache: string;
  saveReports?: string;
  pairs?: string;
  maxSeconds?: number;
  fresh: boolean;
  check: boolean;
  minFreeGb: number;
  noPrecise: boolean;
}

export function parseArgs(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Args {
  const out: Args = {
    cache: env.CODEPLUMB_ORIGIN_CACHE || join(homedir(), ".cache", "codeplumb-eval-origin"),
    fresh: false,
    check: false,
    minFreeGb: 30,
    noPrecise: false,
  };
  const value = (i: number, name: string) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new InputError(`${name} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--pair") out.pair = value(i++, a);
    else if (a === "--cache") out.cache = value(i++, a);
    else if (a === "--save-reports") out.saveReports = value(i++, a);
    else if (a === "--pairs") out.pairs = value(i++, a);
    else if (a === "--max-seconds") {
      const v = value(i++, a);
      if (!/^\d{1,3}$/.test(v) || Number(v) < 1 || Number(v) > 600)
        throw new InputError("--max-seconds must be a whole number from 1 to 600");
      out.maxSeconds = Number(v);
    } else if (a === "--min-free-gb") {
      const v = value(i++, a);
      if (!/^\d{1,4}$/.test(v))
        throw new InputError("--min-free-gb must be a whole number of GiB (0 turns the check off)");
      out.minFreeGb = Number(v);
    } else if (a === "--no-precise") out.noPrecise = true;
    else if (a === "--fresh") out.fresh = true;
    else if (a === "--check") out.check = true;
    else throw new InputError(`unknown argument ${a}`);
  }
  return out;
}

const machine = () => `${cpus()[0]?.model ?? "unknown cpu"}, ${cpus().length} cores, node ${process.version}`;

async function main(): Promise<number> {
  try {
    const args = parseArgs(process.argv.slice(2));
    const file = readPairs(args.pairs ? resolve(args.pairs) : undefined);
    const selected = args.pair ? file.pairs.filter((p) => p.id === args.pair) : file.pairs;
    if (selected.length === 0) throw new InputError(`unknown pair ${args.pair}`);
    const cache = resolve(args.cache);
    if (insideRepo(cache))
      throw new InputError(`${cache} is inside this repository; use --cache with another directory`);
    if (args.saveReports && insideRepo(args.saveReports))
      throw new InputError(`${resolve(args.saveReports)} is inside this repository`);
    const cli = resolve(process.env.CODEPLUMB_CLI || join(repoRoot, "plugin/dist/cli.js"));
    if (!existsSync(cli)) throw new InputError(`${cli} not found; run pnpm build`);
    mkdirSync(cache, { recursive: true });
    const statePath = join(cache, "results.json");
    const saveDir = args.saveReports ? resolve(args.saveReports) : undefined;
    const outcome = await runAll(
      file.pairs,
      selected,
      realSteps(cache, cli, args.maxSeconds, args.noPrecise),
      {
        minFreeGb: args.minFreeGb,
        state: args.fresh ? [] : readState(statePath),
        ...(saveDir ? { saveDir } : {}),
        onResult: (s) => writeState(statePath, s),
        log: (s) => process.stderr.write(`${s}\n`),
      },
    );
    process.stdout.write(`machine: ${machine()}\n\n`);
    process.stdout.write(formatTable(selected, outcome.results));
    for (const f of outcome.failed) process.stdout.write(`failed: ${f.id}: ${f.message}\n`);
    if (outcome.stopped) process.stdout.write(`${outcome.stopped}\n`);
    if (outcome.failed.length > 0 || outcome.stopped) return 1;
    if (args.check && missesExpected(selected, outcome.results, args.pair ? derive(selected) : file.expected))
      return 1;
    return 0;
  } catch (err) {
    if (err instanceof InputError) {
      console.error(`eval:origin: ${err.message}`);
      return 2;
    }
    console.error(`eval:origin: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

/** The expected counts of a subset of the pairs (a single-pair run). */
const derive = (pairs: readonly Pair[]): Counts => countRanks(pairs.map((p) => p.expected_rank));

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = await main();
