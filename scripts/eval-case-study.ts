// pnpm eval:case-study --label <name> [--cli <cli.js>] [--only <repo>...] [--out <dir>] [--no-recipe]
//                      [--compare <summary.json>]
//
// Runs the same measurements on every repo of evals/case-studies/repos.json, so two builds, or two batches of
// case studies, can be compared number for number (evals/case-studies/README.md has the rules and the rubric).
// Per repo: a clone at the pinned commit, a cold `init` into an empty data folder (time and peak memory), the graph
// with no recipe, then the graph with the committed recipe of evals/case-studies/recipes/, ground-truth recall,
// review, test selection and bug origin on the repo's fix commits, the edit hook time and the duplicate totals.
// Writes <out>/<label>/<repo>.json, summary.json and summary.md. With --compare, exits 1 when a number got worse.
// Exit 0: done. 1: a regression against --compare. 2: invalid input, including an unusable baseline.
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { cpus, platform, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  baselineProblem,
  baselineSchema,
  type CaseRepo,
  caseReposSchema,
  compare,
  type Dump,
  type FixResult,
  graphMetrics,
  isPlainName,
  isTestPath,
  markdown,
  openapiRecall,
  originHit,
  prismaRecall,
  type RepoResult,
  routeFileRecall,
  type Summary,
  score,
} from "./eval-case-study-score.js";
import { InputError, ossDir, readJson, repoRoot } from "./eval-lib.js";

const home = join(repoRoot, "evals/case-studies");

interface Args {
  label: string;
  cli: string;
  only: string[];
  out: string;
  recipe: boolean;
  compare?: string;
}

function parseArgs(argv: string[]): Args {
  const a: Args = {
    label: "",
    cli: join(repoRoot, "plugin/dist/cli.js"),
    only: [],
    out: join(ossDir(), "case-study-runs"),
    recipe: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const value = () => {
      const v = argv[++i];
      if (!v) throw new InputError(`${k} needs a value`);
      return v;
    };
    if (k === "--label") a.label = value();
    else if (k === "--cli") a.cli = resolve(value());
    else if (k === "--out") a.out = resolve(value());
    else if (k === "--compare") a.compare = resolve(value());
    else if (k === "--no-recipe") a.recipe = false;
    else if (k === "--only")
      while (argv[i + 1] && !argv[i + 1]?.startsWith("--")) a.only.push(argv[++i] as string);
    else throw new InputError(`unknown argument ${k}`);
  }
  if (!isPlainName(a.label))
    throw new InputError("--label <name> is required ([A-Za-z0-9._-]+, not . or ..)");
  if (!existsSync(a.cli)) throw new InputError(`${a.cli} does not exist; run pnpm build or pass --cli`);
  return a;
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

interface Ran {
  ok: boolean;
  ms: number;
  stdout: string;
  stderr: string;
  /** Peak resident memory of the largest process of the run, when /usr/bin/time can say. */
  rssMb: number | null;
}

/** One CLI call in the clone. `timed` wraps it in /usr/bin/time for the peak memory. */
function cli(
  a: Args,
  cwd: string,
  dataDir: string,
  args: string[],
  opts: { timed?: boolean; input?: string } = {},
): Ran {
  const timeFlag = platform() === "darwin" ? "-l" : "-v";
  const useTime = opts.timed && existsSync("/usr/bin/time");
  const [cmd, argv] = useTime
    ? ["/usr/bin/time", [timeFlag, process.execPath, a.cli, ...args]]
    : [process.execPath, [a.cli, ...args]];
  const started = performance.now();
  const r = spawnSync(cmd, argv, {
    cwd,
    encoding: "utf8",
    input: opts.input ?? "",
    maxBuffer: 2 ** 31 - 1,
    // The Go indexer's build cache grows by gigabytes a repo: it lives with the run and is deleted after each repo.
    env: {
      ...process.env,
      CODEPLUMB_DATA_DIR: dataDir,
      CODEPLUMB_TELEMETRY: "0",
      GOCACHE: join(dirname(dataDir), "..", "go-build"),
    },
  });
  const ms = Math.round(performance.now() - started);
  const stderr = r.stderr ?? "";
  const mac = stderr.match(/(\d+)\s+maximum resident set size/);
  const linux = stderr.match(/Maximum resident set size \(kbytes\): (\d+)/);
  const rssMb = mac
    ? Math.round(Number(mac[1]) / 2 ** 20)
    : linux
      ? Math.round(Number(linux[1]) / 1024)
      : null;
  return { ok: r.status === 0, ms, stdout: r.stdout ?? "", stderr, rssMb };
}

const firstLine = (s: string): string =>
  s
    .trim()
    .split("\n")
    .find((l) => l.trim() !== "") ?? "";
const num = (text: string, re: RegExp): number | null => {
  const m = text.match(re);
  return m ? Number(m[1]) : null;
};
const lastLine = (s: string): string => s.trim().split("\n").at(-1)?.slice(0, 300) ?? "";
const json = <T>(r: Ran): T | null => {
  try {
    return JSON.parse(r.stdout) as T;
  } catch {
    return null;
  }
};
/** The JSON a call printed, or null with the reason added to `errors`. */
function answer<T>(r: Ran, what: string, errors: string[]): T | null {
  const value = r.ok ? json<T>(r) : null;
  if (value === null)
    errors.push(`${what}: ${r.ok ? "no JSON output" : lastLine(r.stderr || r.stdout) || "exit not 0"}`);
  return value;
}

function ensureClone(r: CaseRepo): string {
  const dir = join(ossDir(), "case-studies", r.name);
  if (!existsSync(join(dir, ".git"))) {
    mkdirSync(join(ossDir(), "case-studies"), { recursive: true });
    // Full history: origin and the rules backtest read it.
    execFileSync("git", ["clone", "--no-checkout", "-q", r.url, dir], { stdio: "inherit" });
  } else {
    try {
      git(dir, "cat-file", "-e", `${r.sha}^{commit}`);
    } catch {
      git(dir, "fetch", "-q", "origin");
    }
  }
  git(dir, "checkout", "-q", "-f", "--detach", r.sha);
  git(dir, "clean", "-fdq");
  rmSync(join(dir, ".codeplumb"), { recursive: true, force: true });
  git(dir, "checkout", "-q", "--", ".");
  return dir;
}

function dumpOf(a: Args, dir: string, dataDir: string): Dump | null {
  const d = json<Partial<Dump>>(cli(a, dir, dataDir, ["index", "--no-precise", "--dump"]));
  // A graph with no framework nodes leaves the key out.
  return d ? { files: d.files ?? [], edges: d.edges ?? [], adapterNodes: d.adapterNodes ?? [] } : null;
}

function measureFix(
  a: Args,
  dir: string,
  dataDir: string,
  fix: CaseRepo["fixes"][number],
  errors: string[],
): FixResult {
  const range = `${fix.sha}^...${fix.sha}`;
  const what = (name: string) => `${name} ${fix.sha.slice(0, 9)}`;
  const review = cli(a, dir, dataDir, ["review", range, "--json"]);
  const reviewed = answer<{ impact?: { risk?: { score?: number } } }>(review, what("review"), errors);
  const risk = reviewed?.impact?.risk?.score ?? null;
  const tests = answer<{ selected: string[]; total_tests: number; commands: { command: string }[] }>(
    cli(a, dir, dataDir, ["tests", range, "--mode", "safe", "--json"]),
    what("tests"),
    errors,
  );
  const touched = git(dir, "diff", "--name-only", "--diff-filter=AM", `${fix.sha}^`, fix.sha)
    .split("\n")
    .filter((p) => p && isTestPath(p));
  const selected = new Set(tests?.selected ?? []);
  const origin = answer<{ likely: { key?: string; sha?: string }[] }>(
    cli(a, dir, dataDir, ["origin", range, "--json", "--head-is-checkout"]),
    what("origin"),
    errors,
  );
  const top = origin?.likely[0];
  return {
    sha: fix.sha,
    reviewMs: review.ok ? review.ms : null,
    risk,
    testsSelected: tests ? tests.selected.length : null,
    testsTotal: tests?.total_tests ?? null,
    testCommand: tests?.commands[0]?.command.slice(0, 200) ?? null,
    touchedTestsSelected:
      tests && touched.length > 0 ? touched.filter((p) => selected.has(p)).length / touched.length : null,
    originTop: top?.key ?? null,
    originHit: origin && fix.introducedBy ? originHit(fix.introducedBy, top) : null,
  };
}

const COMMENT: Record<string, string> = { py: "#", clj: ";", cljs: ";", cljc: ";" };

/** Two edits of one source file, each followed by the edit hook as a harness would call it. */
function measureHook(a: Args, dir: string, dataDir: string, dump: Dump, r: CaseRepo): RepoResult["hookMs"] {
  const fromFix = r.fixes[0]
    ? git(dir, "diff", "--name-only", "--diff-filter=M", `${r.fixes[0].sha}^`, r.fixes[0].sha).split("\n")
    : [];
  const indexed = new Set(dump.files.map((f) => f.path));
  const pick = [...fromFix, ...dump.files.map((f) => f.path)].find(
    (p) =>
      indexed.has(p) &&
      !isTestPath(p) &&
      /\.(ts|tsx|js|go|rs|java|cs|py|clj[sc]?)$/.test(p) &&
      existsSync(join(dir, p)),
  );
  if (!pick) return null;
  const file = join(dir, pick);
  const mark = COMMENT[pick.slice(pick.lastIndexOf(".") + 1)] ?? "//";
  const payload = JSON.stringify({
    session_id: "case-study",
    cwd: dir,
    hook_event_name: "PostToolUse",
    tool_name: "Edit",
    tool_input: { file_path: file },
  });
  const times: number[] = [];
  try {
    for (let i = 0; i < 2; i++) {
      appendFileSync(file, `\n${mark} case-study probe ${i}\n`);
      const ran = cli(a, dir, dataDir, ["hook", "post-tool-use"], { input: payload });
      if (!ran.ok) throw new Error(`post-tool-use: ${lastLine(ran.stderr || ran.stdout)}`);
      times.push(ran.ms);
    }
  } finally {
    git(dir, "checkout", "-q", "--", pick);
    cli(a, dir, dataDir, ["heal"]);
  }
  return { first: times[0] ?? 0, later: times[1] ?? 0 };
}

function recallOf(r: CaseRepo, dir: string, dump: Dump, tables: number): RepoResult["recall"] {
  const out: RepoResult["recall"] = {};
  if (r.recall?.openapi) {
    const spec = JSON.parse(readFileSync(join(dir, r.recall.openapi), "utf8"));
    const labels = dump.adapterNodes.flatMap((n) => (n.kind === "endpoint" && n.label ? [n.label] : []));
    out.openapi = openapiRecall(spec, labels);
  }
  if (r.recall?.routeFiles) out.routeFiles = routeFileRecall(dump, r.recall.routeFiles);
  if (r.recall?.prismaSchemas) {
    const re = new RegExp(r.recall.prismaSchemas);
    const schemas = git(dir, "ls-files")
      .split("\n")
      .filter((p) => re.test(p))
      .map((p) => readFileSync(join(dir, p), "utf8"));
    out.prismaModels = prismaRecall(schemas, tables);
  }
  return out;
}

const emptyResult = (r: CaseRepo): RepoResult => ({
  name: r.name,
  role: r.role,
  files: 0,
  coldIndexMs: null,
  peakRssMb: null,
  parseErrors: null,
  precise: {},
  outOfBox: null,
  withRecipe: null,
  recipe: "none",
  recipeRules: null,
  recall: {},
  fixes: [],
  hookMs: null,
  duplicates: null,
  errors: [],
});

function runRepo(a: Args, r: CaseRepo, outDir: string): RepoResult {
  const res = emptyResult(r);
  const step = <T>(what: string, fn: () => T): T | null => {
    try {
      return fn();
    } catch (err) {
      res.errors.push(`${what}: ${firstLine((err as Error).message)}`);
      return null;
    }
  };
  const dir = step("clone", () => ensureClone(r));
  if (!dir) return res;
  const dataDir = join(outDir, "data", r.name);
  rmSync(dataDir, { recursive: true, force: true });
  mkdirSync(dataDir, { recursive: true });
  for (const argv of r.setup ?? [])
    step(`setup ${argv[0]}`, () =>
      execFileSync(argv[0] as string, argv.slice(1), { cwd: dir, stdio: "ignore" }),
    );

  const init = cli(a, dir, dataDir, ["init"], { timed: true });
  const text = `${init.stdout}\n${init.stderr}`;
  res.files = num(text, /Indexed (\d+) files/) ?? 0;
  res.parseErrors = num(text, /parse errors:\s+(\d+)/);
  res.peakRssMb = init.rssMb;
  for (const m of text.matchAll(/^\s*precise:\s+(\w+) (\w+)(.*)$/gm)) {
    res.precise[m[1] as string] = m[2] as string;
    // Why an indexer did not finish is a result of the run, so it goes into the report.
    if (m[2] !== "ok") res.errors.push(`precise ${m[1]} ${m[2]}${(m[3] ?? "").slice(0, 300)}`);
  }
  if (!init.ok || res.files === 0) {
    res.errors.push(`init: ${firstLine(init.stderr) || "no index"}`);
    return res;
  }
  res.coldIndexMs = init.ms;

  let dump = step("dump", () => dumpOf(a, dir, dataDir));
  if (dump) res.outOfBox = graphMetrics(dump);

  const recipe = join(home, "recipes", `${r.name}.recipe.json`);
  if (a.recipe && existsSync(recipe)) {
    res.recipe = "failed";
    step("recipe", () => {
      mkdirSync(join(dir, ".codeplumb"), { recursive: true });
      copyFileSync(recipe, join(dir, ".codeplumb/recipe.json"));
      const adopt = cli(a, dir, dataDir, ["recipe", "adopt"]);
      if (!adopt.ok) throw new Error(`adopt: ${lastLine(adopt.stderr || adopt.stdout)}`);
      // The index of `main` reads the committed recipe and its lock.
      git(dir, "add", "-f", ".codeplumb/recipe.json", ".codeplumb/recipe.lock.json");
      git(
        dir,
        "-c",
        "user.name=case-study",
        "-c",
        "user.email=case-study@localhost",
        "commit",
        "-q",
        "--no-verify",
        "-m",
        "case-study recipe",
      );
      const again = cli(a, dir, dataDir, ["index", "--no-precise"]);
      if (!again.ok) throw new Error(`index: ${firstLine(again.stderr)}`);
      dump = dumpOf(a, dir, dataDir);
      if (!dump) throw new Error("dump: no JSON output");
      res.withRecipe = graphMetrics(dump);
      res.recipe = "adopted";
      const status = cli(a, dir, dataDir, ["recipe", "status"]).stdout;
      const total = num(status, /rules:\s+(\d+)/);
      if (total !== null) res.recipeRules = { total, stale: num(status, /(\d+) stale/) ?? 0 };
    });
  }

  if (dump) {
    const d = dump;
    const tables = (res.withRecipe ?? res.outOfBox)?.tables ?? 0;
    res.recall = step("recall", () => recallOf(r, dir, d, tables)) ?? {};
    for (const fix of r.fixes) {
      const f = step(`fix ${fix.sha.slice(0, 9)}`, () => measureFix(a, dir, dataDir, fix, res.errors));
      if (f) res.fixes.push(f);
    }
    res.hookMs = step("hook", () => measureHook(a, dir, dataDir, d, r));
  }

  step("duplicates", () => {
    const dups = json<{
      summary: { clusters: number; duplicateLines: number };
      clusters: { id: string; tier: string; members: { path: string; line: number; name: string }[] }[];
    }>(cli(a, dir, dataDir, ["duplicates", "--json"]));
    if (!dups) throw new Error("no JSON");
    // Every n-th group by id, at most 20: the sample a person labels in evals/case-studies/labels/<repo>.dups.json.
    const sorted = [...dups.clusters].sort((x, y) => (x.id < y.id ? -1 : 1));
    const every = Math.max(1, Math.floor(sorted.length / 20));
    const sample = sorted.filter((_, i) => i % every === 0).slice(0, 20);
    writeFileSync(
      join(outDir, `${r.name}.dup-sample.json`),
      `${JSON.stringify(
        sample.map((c) => ({
          id: c.id,
          tier: c.tier,
          members: c.members.map((m) => `${m.path}:${m.line} ${m.name}`),
        })),
        null,
        2,
      )}\n`,
    );
    const labelsFile = join(home, "labels", `${r.name}.dups.json`);
    const labels: Record<string, boolean> = existsSync(labelsFile)
      ? JSON.parse(readFileSync(labelsFile, "utf8"))
      : {};
    const judged = dups.clusters.filter((c) => c.id in labels);
    res.duplicates = {
      groups: dups.summary.clusters,
      lines: dups.summary.duplicateLines,
      labelled: judged.length,
      correct: judged.filter((c) => labels[c.id]).length,
    };
  });
  return res;
}

function main(): number {
  try {
    const a = parseArgs(process.argv.slice(2));
    const all = readJson(join(home, "repos.json"), caseReposSchema, "repos file").repos;
    for (const n of a.only) if (!all.some((r) => r.name === n)) throw new InputError(`unknown repo ${n}`);
    const outDir = join(a.out, a.label);
    const selected = all.filter((x) => a.only.length === 0 || a.only.includes(x.name));
    // Read now: a run takes hours and writes summary.json into its own folder.
    let before: Summary | undefined;
    if (a.compare) {
      const baseline = readJson(a.compare, baselineSchema, "baseline");
      const problem =
        dirname(a.compare) === outDir
          ? "the baseline is in this run's own output folder"
          : baselineProblem(
              baseline,
              a.label,
              selected.map((r) => r.name),
            );
      if (problem) throw new InputError(`baseline ${a.compare}: ${problem}`);
      before = baseline as unknown as Summary;
    }
    mkdirSync(outDir, { recursive: true });
    const summary: Summary = {
      label: a.label,
      cli: a.cli,
      cliVersion: execFileSync(process.execPath, [a.cli, "--version"], { encoding: "utf8" }).trim(),
      machine: `${platform()} ${process.arch}, ${cpus().length} cores, ${Math.round(totalmem() / 2 ** 30)} GB, Node ${process.versions.node}`,
      repos: [],
    };
    for (const r of selected) {
      console.log(`${r.name} ...`);
      let res: RepoResult;
      try {
        res = runRepo(a, r, outDir);
      } catch (err) {
        // One repo must not end the run: it is reported as failed and the next one starts.
        res = { ...emptyResult(r), errors: [`run: ${firstLine((err as Error).message)}`] };
      }
      // The index data and the Go build cache of a finished repo are not read again.
      rmSync(join(outDir, "data", r.name), { recursive: true, force: true });
      rmSync(join(outDir, "go-build"), { recursive: true, force: true });
      const scored = { ...res, scores: score(res) };
      summary.repos.push(scored);
      writeFileSync(join(outDir, `${r.name}.json`), `${JSON.stringify(scored, null, 2)}\n`);
      writeFileSync(join(outDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
      writeFileSync(join(outDir, "summary.md"), markdown(summary));
      for (const e of res.errors) console.log(`  error: ${e}`);
    }
    console.log(`wrote ${join(outDir, "summary.md")}`);
    if (!before) return 0;
    const result = compare(before, summary);
    for (const name of result.notInBaseline) console.log(`not in baseline: ${name}`);
    for (const x of result.skipped) console.log(`skipped ${x.repo} ${x.metric}: unmeasured in the baseline`);
    const worse = result.regressions;
    for (const w of worse)
      console.log(`regression ${w.repo} ${w.metric}: ${w.before} -> ${w.after ?? "unmeasured"}`);
    console.log(
      worse.length === 0 ? `no regression against ${before.label}` : `${worse.length} regression(s)`,
    );
    return worse.length === 0 ? 0 : 1;
  } catch (err) {
    if (!(err instanceof InputError)) throw err;
    console.error(`eval:case-study: ${err.message}`);
    return 2;
  }
}

process.exit(main());
