/**
 * The spike of issue #470. `pnpm exec tsx scripts/spikes/graph-search/run.ts <step>`:
 *
 * - `names`: draws the 50 names from the index of the commit in `names.json` and writes them there.
 * - `share --projects <dir> --folders <glob,...> --checkout <dir> [--root <dir> ...]`: the share of search calls that
 *   are one indexed name, from session transcripts.
 * - `completeness --rg <path>`: the 50 names against `rg -n -w`.
 * - `cost [--smoke]`: the hook and the off switches. `--smoke` checks that they run and records nothing.
 *
 * The index is built from a clean clone in `.scratch/` beside this file, which is removed afterwards. `results.json`
 * holds numbers only; nothing from a transcript is printed or written.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { build } from "tsup";
import {
  type CodePlumbPaths,
  indexRepo,
  openStore,
  resolvePaths,
  type Store,
} from "../../../packages/core/src/index.js";
import { external } from "../../../tsup.config.js";
import { IDENTIFIER } from "./calls.js";
import { drawNames, NAME_COUNT, pool, SEED, scoreName } from "./completeness.js";
import { loadPercent, RUNS, time } from "./cost.js";
import { directoryCheck, measureShare, transcriptFiles } from "./sessions.js";

const HERE = import.meta.dirname;
const ROOT = join(HERE, "../../..");
const SCRATCH = join(HERE, ".scratch");
const BUILD = join(HERE, ".build");
const RESULTS = join(HERE, "results.json");
const NAMES = join(HERE, "names.json");
const MIN_FREE_BYTES = 6 * 1024 ** 3;

const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;
const names = readJson<{ commit: string; seed: number; names: string[] }>(NAMES);

/** Throws unless every leaf is a number or null: no text can reach the results file. */
function assertNumbers(value: unknown): void {
  if (value === null || typeof value === "number") return;
  if (typeof value !== "object") throw new Error("results must hold numbers only");
  for (const v of Object.values(value)) assertNumbers(v);
}

function record(section: string, value: unknown): void {
  const results = existsSync(RESULTS) ? readJson<Record<string, unknown>>(RESULTS) : {};
  results[section] = value;
  assertNumbers(results);
  writeFileSync(RESULTS, `${JSON.stringify(results, null, 2)}\n`);
  execFileSync("pnpm", ["exec", "biome", "format", "--write", RESULTS], { cwd: ROOT, stdio: "ignore" });
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function checkDisk(): void {
  const s = statfsSync(HERE);
  if (s.bavail * s.bsize < MIN_FREE_BYTES) throw new Error("under 6 GB of disk is free");
}

interface Index {
  clone: string;
  data: NodeJS.ProcessEnv;
  paths: CodePlumbPaths;
  store: Store;
}

/** Indexes a clean clone of the commit (inferred edges: no SCIP indexer), runs `use`, and removes both. */
async function withIndex<T>(use: (index: Index) => T | Promise<T>): Promise<T> {
  checkDisk();
  rmSync(SCRATCH, { recursive: true, force: true });
  mkdirSync(SCRATCH, { recursive: true });
  try {
    const clone = join(SCRATCH, "clone");
    const git = (...args: string[]): void => {
      execFileSync("git", args, { stdio: "ignore" });
    };
    git("clone", "-q", "--no-checkout", ROOT, clone);
    git("-C", clone, "checkout", "-q", "--detach", names.commit);
    const data = { HOME: join(SCRATCH, "home"), CLAUDE_PLUGIN_DATA: join(SCRATCH, "data") };
    const paths = resolvePaths(clone, data);
    process.env.CODEPLUMB_PRECISE = "off";
    await indexRepo(paths, { layer: "main" });
    checkDisk();
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    try {
      return await use({ clone, data, paths, store });
    } finally {
      store.close();
    }
  } finally {
    rmSync(SCRATCH, { recursive: true, force: true });
  }
}

const identifiers = (store: Store): string[] =>
  store
    .effectiveSymbols()
    .map((s) => s.name)
    .filter((n) => IDENTIFIER.test(n));

const step = process.argv[2];
const { values } = parseArgs({
  args: process.argv.slice(3),
  options: {
    projects: { type: "string", default: join(homedir(), ".claude/projects") },
    folders: { type: "string" },
    checkout: { type: "string" },
    root: { type: "string", multiple: true, default: [] },
    remote: { type: "string", default: "jbknick/codeplumb" },
    rg: { type: "string", default: "rg" },
    smoke: { type: "boolean", default: false },
  },
});

async function main(): Promise<void> {
  if (step === "names") {
    await withIndex(({ store }) => {
      const drawn = drawNames(identifiers(store), NAME_COUNT, SEED);
      writeFileSync(
        NAMES,
        `${JSON.stringify({ commit: names.commit, seed: SEED, names: drawn }, null, 2)}\n`,
      );
      process.stdout.write(`${drawn.length} names\n`);
    });
  } else if (step === "share") {
    const { folders, checkout } = values;
    if (folders === undefined || checkout === undefined)
      throw new Error("share needs --folders and --checkout");
    const worktrees = execFileSync("git", ["-C", checkout, "worktree", "list", "--porcelain"], {
      encoding: "utf8",
    })
      .split("\n")
      .flatMap((l) => (l.startsWith("worktree ") ? [l.slice("worktree ".length)] : []));
    const inRepo = directoryCheck({ remote: values.remote, roots: [checkout, ...worktrees, ...values.root] });
    const files = transcriptFiles(values.projects, folders.split(","));
    await withIndex(async ({ store }) => {
      record("share", await measureShare(files, new Set(identifiers(store)), inRepo));
    });
  } else if (step === "completeness") {
    await withIndex(({ clone, store }) => {
      const scores = names.names.map((name) => scoreName(store, values.rg, clone, name));
      record("completeness", { ...pool(scores), by_name: scores });
    });
  } else if (step === "cost") {
    await measureCost(values.smoke);
  } else throw new Error("the step is one of names, share, completeness, cost");
}

async function measureCost(smoke: boolean): Promise<void> {
  const runs = smoke ? 2 : RUNS;
  const load = loadPercent();
  await build({
    config: false,
    entry: { hook: join(HERE, "hook.ts") },
    outDir: BUILD,
    format: ["esm"],
    platform: "node",
    external,
    silent: true,
  });
  try {
    await withIndex(({ clone, data }) => {
      const env = { ...process.env, ...data, CODEPLUMB_PRECISE: "off", CLAUDE_PROJECT_DIR: clone };
      // The first of the 50 names: what is searched for does not depend on the data of any session.
      const input = JSON.stringify({
        cwd: clone,
        hook_event_name: "PreToolUse",
        tool_name: "Grep",
        tool_input: { pattern: names.names[0] },
      });
      const silent = (out: string): boolean => out.trim() === "";
      const timings = {
        load_percent: load,
        on: time(`node "${join(BUILD, "hook.js")}"`, input, env, runs, (out) =>
          out.includes("additionalContext"),
        ),
        off_launcher_starts_node: time(
          `"${join(ROOT, "plugin/bin/codeplumb")}" hook post-tool-use`,
          "{}",
          env,
          runs,
          () => true,
        ),
        off_marker_missing: time(`"${join(HERE, "hook-off.sh")}"`, input, env, runs, silent),
        off_shell_only: time(":", input, env, runs, silent),
      };
      if (smoke) process.stdout.write("every timed command ran\n");
      else record("cost", timings);
    });
  } finally {
    rmSync(BUILD, { recursive: true, force: true });
  }
}

// An error message can hold a path, and a parse error a line of a transcript: only its kind is printed.
main().catch((error: NodeJS.ErrnoException) => {
  process.stderr.write(`failed: ${error.code ?? error.name}\n`);
  if (step === "names" || step === "cost") process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
