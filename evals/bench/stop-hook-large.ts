/**
 * Stop hook benchmark on a large repo (spec section 14): the whole turn-end check (boundary crossings, new import
 * cycles, duplicates, suppressions, catch log) on a generated TypeScript monorepo of about 500k lines, with the real
 * database.
 *
 * Usage: pnpm tsx evals/bench/stop-hook-large.ts [--json] [--runs 20] [--baseline] [--keep]
 *
 * The repo is generated deterministically into a temp dir: 20 workspace packages of 250 files (5,000 files, 100 lines
 * each), real relative and package imports (a package imports the one below it), a few import cycles that exist from
 * the start, `.codeplumb/rules.json` with one boundary group per package, and a git history with a `main` base and a
 * feature branch checked out. It is indexed once (the work of `codeplumb init`, not timed). Each run records a turn of
 * 5 edits through PostToolUse (not timed): one boundary crossing, one new import cycle, one `@ts-ignore`, one
 * near-duplicate function and one comment; then it times one `node cli.js hook stop` child process from spawn to exit,
 * so the timing includes Node's start-up. After the run the edits are reverted and re-indexed (not timed). The CLI is
 * bundled from the current source into a temp plugin home, so no build is needed.
 *
 * Prints p50, p95 and max wall time and, from `CODEPLUMB_HOOK_TIMING=1` (an env-gated timing log of the hook, off by
 * default), the median of each step. `--json` writes one line on stdout: `{ "files", "lines", "runs", "p50_ms",
 * "p95_ms", "max_ms", "under_1500_ms", "found", "steps_ms" }`. `--baseline` prints the same without failing on the
 * budget (the numbers before a fix; the missing-findings check still applies). Exits 1 when the p95 is not under the
 * 1,500 ms budget or a run's note lacks one of the four expected findings.
 */
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { cpus, platform, release, tmpdir, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { runHook } from "../../packages/cli/src/hooks/entry.js";
import { indexRepo, resolvePaths } from "../../packages/core/src/index.js";
import { bundlePlugin } from "../../scripts/testBundle.js";

const json = process.argv.includes("--json");
const baseline = process.argv.includes("--baseline");
const runsAt = process.argv.indexOf("--runs");
const runs = runsAt >= 0 ? Number(process.argv[runsAt + 1]) : 20;
const BUDGET_MS = 1500;
const PACKAGES = 20;
const FNS_PER_FILE = 7;
const filesAt = process.argv.indexOf("--files");
const FILES_PER_PACKAGE = filesAt >= 0 ? Number(process.argv[filesAt + 1]) : 250;
const profAt = process.argv.indexOf("--cpu-prof");
/** `--cpu-prof <dir>`: writes a V8 CPU profile of each timed Stop child to `<dir>` (for finding hot spots). */
const profDir = profAt >= 0 ? process.argv[profAt + 1] : undefined;
const log = (s: string): void => void process.stderr.write(`${s}\n`);

const pad = (n: number): string => String(n).padStart(2, "0");
const pkgName = (p: number): string => `p${pad(p)}`;
const filePath = (p: number, k: number): string => `packages/${pkgName(p)}/src/f${k}.ts`;

/** A small deterministic generator (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One function of about 15 lines whose statement sequence depends on `seed`, so no two functions are alike. */
function fn(name: string, seed: number, nameSalt = ""): string {
  const r = rng(seed);
  const pick = (n: number): number => Math.floor(r() * n);
  const lines: string[] = [
    `export function ${name}(input: number, items: string[]): number {`,
    "  let acc = input;",
  ];
  for (let i = 0; i < 9; i++) {
    const n = 2 + pick(40);
    switch (pick(10)) {
      case 0:
        lines.push(`  for (const s of items) acc += s.length * ${n};`);
        break;
      case 1:
        lines.push(`  if (acc > ${n}) acc -= ${n}; else acc += items.length;`);
        break;
      case 2:
        lines.push(`  acc = Math.max(acc, items.length + ${n});`);
        break;
      case 3:
        lines.push(`  while (acc > ${n * 7}) acc = Math.floor(acc / ${2 + (n % 3)});`);
        break;
      case 4:
        lines.push(`  acc += items.filter((s) => s.length > ${n % 9}).length;`);
        break;
      case 5:
        lines.push(`  if (items.length === 0) { acc *= ${n}; } else { acc -= items[0]?.length ?? 0; }`);
        break;
      case 6:
        lines.push(`  acc = items.reduce((t, s) => t + s.charCodeAt(0) % ${n}, acc);`);
        break;
      case 7:
        lines.push(`  try { acc += JSON.parse(items.join("")).length ?? ${n}; } catch { acc -= ${n}; }`);
        break;
      case 8:
        lines.push(
          `  switch (acc % ${3 + (n % 4)}) { case 0: acc += ${n}; break; case 1: acc -= 1; break; default: acc *= 2; }`,
        );
        break;
      default:
        lines.push(`  acc = items.map((s) => s.length).sort((a, b) => b - a)[${n % 3}] ?? acc;`);
    }
  }
  lines.push(`  return acc + ${nameSalt.length};`, "}");
  return lines.join("\n");
}

/** File k of package p: imports from lower files of its package (and, every tenth file, from the package below). */
function source(p: number, k: number): string {
  const lines: string[] = [];
  const own = [k - 1, k - 7, k - 31].filter((x) => x >= 0);
  for (const o of new Set(own)) lines.push(`import { fn${o}_0 } from "./f${o}";`);
  if (p > 0 && k % 10 === 0)
    lines.push(`import { fn${k}_0 as below${k} } from "../../${pkgName(p - 1)}/src/f${k}";`);
  // A few cycles from the start: file 200 and 201 import each other in packages 3, 7, 11 and 15.
  if (k === 200 && p % 4 === 3) lines.push(`import { fn201_1 } from "./f201";`);
  lines.push("");
  const used = [...new Set(own)].map((o) => `fn${o}_0(0, [])`);
  if (p > 0 && k % 10 === 0) lines.push(`export const below${k}Value = below${k}(1, []);`);
  if (k === 200 && p % 4 === 3) lines.push("export const cyc = fn201_1(1, []);");
  for (let j = 0; j < FNS_PER_FILE; j++) {
    lines.push(fn(`fn${k}_${j}`, p * 1_000_003 + k * 131 + j * 7 + 1));
    lines.push("");
  }
  lines.push(`export const used${k} = [${used.join(", ")}];`);
  return `${lines.join("\n")}\n`;
}

function generate(dir: string): { files: number; lines: number } {
  let files = 0;
  let lines = 0;
  const put = (rel: string, text: string): void => {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text);
    files++;
    lines += text.split("\n").length - 1;
  };
  put(
    "package.json",
    JSON.stringify({ name: "bench-root", private: true, packageManager: "pnpm@10.31.0" }, null, 2),
  );
  put("pnpm-workspace.yaml", 'packages:\n  - "packages/*"\n');
  put(
    "tsconfig.base.json",
    JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", strict: true } }),
  );
  for (let p = 0; p < PACKAGES; p++) {
    put(
      `packages/${pkgName(p)}/package.json`,
      JSON.stringify({
        name: `@bench/${pkgName(p)}`,
        version: "0.0.0",
        private: true,
        type: "module",
        main: "./src/f0.ts",
      }),
    );
    for (let k = 0; k < FILES_PER_PACKAGE; k++) put(filePath(p, k), source(p, k));
  }
  // One boundary group per package; package p may use the package below it.
  const groups = Array.from({ length: PACKAGES }, (_, p) => ({
    id: `g${pad(p)}`,
    name: `Package ${pad(p)}`,
    selectors: [{ type: "glob", glob: `packages/${pkgName(p)}/**` }],
    mayUse: p === 0 ? [] : [`g${pad(p - 1)}`],
  }));
  put(".codeplumb/rules.json", `${JSON.stringify({ version: 1, groups, checks: {} }, null, 2)}\n`);
  return { files, lines };
}

const GIT_ENV = {
  GIT_AUTHOR_NAME: "CodePlumb Bench",
  GIT_AUTHOR_EMAIL: "bench@example.invalid",
  GIT_COMMITTER_NAME: "CodePlumb Bench",
  GIT_COMMITTER_EMAIL: "bench@example.invalid",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
};

/** The five edits of a turn, as `[file, text appended]`. */
function turnEdits(run: number): [string, string][] {
  const t = `Run${run}`;
  return [
    // A crossing: package 12 may use only package 11, and imports a symbol of package 3.
    [
      filePath(12, 5),
      `\nimport { fn10_0 as crossed${t} } from "../../${pkgName(3)}/src/f10";\nexport const useCrossed${t} = crossed${t}(1, []);\n`,
    ],
    // A new cycle: file 100 of package 5 imports file 101, which imports file 100.
    [
      filePath(5, 100),
      `\nimport { fn101_2 as cycled${t} } from "./f101";\nexport const useCycled${t} = cycled${t}(1, []);\n`,
    ],
    // A suppression.
    [filePath(8, 50), `\n// @ts-ignore\nexport const ignored${t}: number = "x";\n`],
    // A near-duplicate of function 3 of file 30 of package 17 (renamed, same statements).
    [filePath(2, 60), `\n${fn(`copyOf${t}`, 17 * 1_000_003 + 30 * 131 + 3 * 7 + 1)}\n`],
    // A harmless edit.
    [filePath(14, 20), `\n// note ${t}\n`],
  ];
}

const EXPECT: [string, RegExp][] = [
  ["crossing", /imports .*does not list/],
  ["cycle", /new import cycle/],
  ["suppression", /added suppression/],
  ["duplicate", /looks like/],
];

function stopHook(cli: string, cwd: string, env: NodeJS.ProcessEnv, session: string) {
  return new Promise<{ out: string; err: string; ms: number }>((done) => {
    const t0 = performance.now();
    const child = spawn(
      "node",
      [...(profDir === undefined ? [] : ["--cpu-prof", "--cpu-prof-dir", profDir]), cli, "hook", "stop"],
      { cwd, env },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString();
    });
    child.stderr.on("data", (d: Buffer) => {
      err += d.toString();
    });
    child.on("close", () => done({ out, err, ms: performance.now() - t0 }));
    child.stdin.end(JSON.stringify({ session_id: session, cwd }));
  });
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor((s.length - 1) / 2)] as number;
};

const bundle = await bundlePlugin(["cli"]);
const data = mkdtempSync(join(tmpdir(), "codeplumb-stop-large-bench-"));
const repo = join(data, "bench-repo");
try {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...GIT_ENV,
    HOME: join(data, "home"),
    CLAUDE_PLUGIN_DATA: data,
  };
  const git = (...args: string[]): string =>
    execFileSync("git", args, { cwd: repo, env, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  mkdirSync(repo, { recursive: true });
  const size = generate(repo);
  git("init", "-q", "-b", "main");
  git("config", "commit.gpgsign", "false");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  writeFileSync(join(repo, "NOTES.md"), "bench\n");
  git("add", "-A");
  git("commit", "-q", "-m", "notes");
  git("checkout", "-q", "-b", "feature/bench");
  writeFileSync(join(repo, "NOTES.md"), "bench feature\n");
  git("commit", "-q", "-am", "feature work");
  log(`generated ${size.files} files, ${size.lines} lines`);

  const paths = resolvePaths(repo, env);
  const tIndex = performance.now();
  await indexRepo(paths, { layer: "main" });
  log(`indexed in ${((performance.now() - tIndex) / 1000).toFixed(1)} s`);

  const post = (session: string, rel: string) =>
    runHook(
      "post-tool-use",
      [],
      repo,
      env,
      () => undefined,
      JSON.stringify({
        session_id: session,
        cwd: repo,
        tool_name: "Write",
        tool_input: { file_path: join(repo, rel) },
      }),
    );

  const stopEnv = { ...env, CODEPLUMB_HOOK_TIMING: "1" };
  const times: number[] = [];
  const steps = new Map<string, number[]>();
  let missing = 0;
  let note = "";
  for (let run = 0; run < runs; run++) {
    const session = `bench-${run}`;
    const edits = turnEdits(run);
    for (const [rel, text] of edits) {
      appendFileSync(join(repo, rel), text);
      await post(session, rel);
    }
    const r = await stopHook(join(bundle.home, "dist/cli.js"), repo, stopEnv, session);
    times.push(r.ms);
    note = r.out;
    const lost = EXPECT.filter(([, re]) => !re.test(r.out)).map(([name]) => name);
    if (lost.length > 0) {
      missing++;
      log(`run ${run}: no ${lost.join(", ")} finding in: ${r.out.slice(0, 600)}`);
    }
    for (const line of r.err.split("\n")) {
      const m = /^codeplumb-timing (\{.*\})$/.exec(line);
      if (m === null) continue;
      for (const [k, v] of Object.entries(JSON.parse(m[1] as string) as Record<string, number>))
        steps.set(k, [...(steps.get(k) ?? []), v]);
    }
    // Revert the turn and re-index its files, so the next run starts from the base (not timed).
    git("checkout", "-q", "--", ".");
    for (const [rel] of edits) await post(`restore-${run}`, rel);
  }
  if (missing > 0) {
    log(`${missing} of ${runs} runs lacked an expected finding; last note: ${note}`);
    process.exitCode = 1;
  }
  const sorted = [...times].sort((a, b) => a - b);
  const at = (q: number): number =>
    sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] as number;
  const p50 = at(0.5);
  const p95 = at(0.95);
  const max = sorted[sorted.length - 1] as number;
  const under = p95 < BUDGET_MS;
  const stepsMs = Object.fromEntries([...steps].map(([k, v]) => [k, Math.round(median(v))]));
  log(
    `machine: ${cpus()[0]?.model ?? "unknown cpu"} x${cpus().length}, ${Math.round(totalmem() / 2 ** 30)} GB, ${platform()} ${release()}, node ${process.version}`,
  );
  log(
    `p50 ${p50.toFixed(0)} ms, p95 ${p95.toFixed(0)} ms, max ${max.toFixed(0)} ms (budget ${BUDGET_MS} ms)`,
  );
  log(`median per step (ms): ${JSON.stringify(stepsMs)}`);
  if (json || baseline)
    process.stdout.write(
      `${JSON.stringify({
        files: size.files,
        lines: size.lines,
        runs,
        p50_ms: Math.round(p50),
        p95_ms: Math.round(p95),
        max_ms: Math.round(max),
        under_1500_ms: under,
        found: runs - missing,
        steps_ms: stepsMs,
      })}\n`,
    );
  if (!under && !baseline) process.exitCode = 1;
} finally {
  rmSync(data, { recursive: true, force: true });
  bundle.cleanup();
}
