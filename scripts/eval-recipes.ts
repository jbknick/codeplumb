// pnpm eval:recipes [--only <name>...] [--runs <n>] [--json <file>] [--report <file>]
// The recipe proof on held-out repos (spec section 13, docs/milestones/M9.md): for each repo that has
// `evals/recipes/<name>.labels.json`, the recipe `docs/recipes/<name>.recipe.json` is run over the pinned clone
// (`pnpm eval:clone`, `$CODEPLUMB_OSS_DIR`) the way `codeplumb recipe check --nodes` does, and the endpoints, tables,
// reads and writes it makes are scored against the hand labels, per kind. Nothing is written into the clone: the
// recipe text is handed to the indexer, which stores into memory and a temporary directory.
//
// Keys. endpoint: `METHOD path|file` (path without a trailing slash, `/` stays); table: the table name (whichever file
// declares it); read and write: `file|table` (the file that holds the call, as in the V2 data-access spike).
// Scope. A label file may name `scope` (path prefixes per kind) and `exclude` (globs): a predicted entry outside the
// scope of its kind, or in an excluded file, is not scored. The labels say how they were sampled.
// Bar (docs/spikes/v2-data-access.md): recall 90% and precision 95% on tables, reads and writes. A kind with no label
// has no recall (n/a); any entry predicted for it counts against precision. Endpoints are reported on the same
// numbers; `looseRecall` also counts a label met by a prediction of the same method and file whose path is the tail of
// the label's path (a missing mount prefix).
// A labeled repo with no `docs/recipes/<name>.recipe.json` is not measured: the report names it (the held-out and
// tuning repos have labels only, by design; `pnpm eval:recipe-gen` measures them) and the summary counts it apart.
// Exit 0: every measured repo meets the Bar. 1: a measured repo is below the Bar, no repo was measured, `--only` names a
// repo without a recipe, or a step failed (a recipe file that exists but cannot be read or parsed is a failure, not a
// skip). 2: invalid input.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import {
  listRecipeNodes,
  parseRecipe,
  type RecipeNodeEntry,
  resolvePaths,
} from "../packages/core/src/index.js";
import { InputError, type Repo, readJson, readRepos, repoRoot, targetDir } from "./eval-lib.js";
import { atLeast, type Frac, frac, show } from "./eval-packs-score.js";

export const KINDS = ["endpoint", "table", "read", "write"] as const;
export type Kind = (typeof KINDS)[number];

const ep = z.strictObject({
  method: z.string().regex(/^[A-Z]+$/),
  path: z.string().min(1),
  file: z.string(),
});
const tbl = z.strictObject({ name: z.string().min(1), file: z.string() });
const access = z.strictObject({ file: z.string(), table: z.string().min(1) });
const prefixes = z.array(z.string());
export const labelsSchema = z.strictObject({
  repo: z.string(),
  sha: z.string().regex(/^[0-9a-f]{40}$/),
  labeledBy: z.string(),
  sampling: z.string().optional(),
  scope: z.strictObject({ endpoints: prefixes, reads: prefixes, writes: prefixes }).partial().optional(),
  exclude: z.array(z.string()).default([]),
  notes: z.array(z.string()).default([]),
  endpoints: z.array(ep),
  tables: z.array(tbl),
  reads: z.array(access),
  writes: z.array(access),
});
export type Labels = z.infer<typeof labelsSchema>;

export const BAR = { recall: 90, precision: 95 } as const;

export interface KindScore {
  labeled: number;
  predicted: number;
  recall: Frac;
  precision: Frac;
  /** Predicted and not labeled, sorted. */
  extra: string[];
  /** Labeled and not predicted, sorted. */
  missed: string[];
  /** Endpoints only: recall when a prediction that is the tail of the label's path counts. */
  looseRecall?: Frac;
}
export type RepoScore = Record<Kind, KindScore>;

const trimSlash = (p: string): string => (p.length > 1 ? p.replace(/\/+$/, "") || "/" : p);
const endpointKey = (method: string, path: string, file: string): string =>
  `${method.toUpperCase()} ${trimSlash(path)}|${file}`;

/** A glob of `*`, `**` and `?` as a regular expression over a whole path. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          re += "(?:.*/)?";
        } else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

const scoreSet = (labeled: Set<string>, predicted: Set<string>): KindScore => {
  const hit = [...labeled].filter((k) => predicted.has(k)).length;
  return {
    labeled: labeled.size,
    predicted: predicted.size,
    recall: frac(hit, labeled.size),
    precision: frac(hit, predicted.size),
    extra: [...predicted].filter((k) => !labeled.has(k)).sort(),
    missed: [...labeled].filter((k) => !predicted.has(k)).sort(),
  };
};

/** The labels against the entries `listRecipeNodes` returned. Pure. */
export function scoreRecipe(labels: Labels, entries: readonly RecipeNodeEntry[]): RepoScore {
  const excluded = labels.exclude.map(globToRegExp);
  const keep = (e: RecipeNodeEntry, scope?: string[]): boolean =>
    !excluded.some((r) => r.test(e.file)) && (!scope || scope.some((p) => e.file.startsWith(p)));
  const pick = (kind: RecipeNodeEntry["kind"], scope?: string[]) =>
    entries.filter((e) => e.kind === kind && keep(e, scope));

  const predictedEndpoints = pick("endpoint", labels.scope?.endpoints).map((e) => {
    const sp = e.label.indexOf(" ");
    return { method: e.label.slice(0, sp), path: e.label.slice(sp + 1), file: e.file };
  });
  const labeledEndpoints = labels.endpoints.map((e) => ({
    ...e,
    key: endpointKey(e.method, e.path, e.file),
  }));
  const predictedKeys = new Set(predictedEndpoints.map((e) => endpointKey(e.method, e.path, e.file)));
  const endpoints = scoreSet(new Set(labeledEndpoints.map((e) => e.key)), predictedKeys);
  const loose = new Set(
    labeledEndpoints
      .filter((l) =>
        predictedEndpoints.some((p) => {
          const lp = trimSlash(l.path);
          const pp = trimSlash(p.path);
          return p.method === l.method && p.file === l.file && (lp === pp || (pp !== "/" && lp.endsWith(pp)));
        }),
      )
      .map((l) => l.key),
  );
  endpoints.looseRecall = frac(loose.size, endpoints.labeled);

  const table = scoreSet(
    new Set(labels.tables.map((t) => t.name)),
    new Set(pick("table").map((e) => e.label)),
  );
  const access = (kind: "read" | "write", list: { file: string; table: string }[], scope?: string[]) =>
    scoreSet(
      new Set(list.map((a) => `${a.file}|${a.table}`)),
      new Set(pick(kind, scope).map((e) => `${e.file}|${e.label}`)),
    );
  return {
    endpoint: endpoints,
    table,
    read: access("read", labels.reads, labels.scope?.reads),
    write: access("write", labels.writes, labels.scope?.writes),
  };
}

/** Recall and precision meet the Bar. A kind with no label has no recall; its predictions still count against precision. */
export const kindMeetsBar = (s: KindScore): boolean =>
  (s.labeled === 0 || atLeast(s.recall, BAR.recall)) &&
  (s.predicted === 0 || atLeast(s.precision, BAR.precision));

/** The Bar is judged on tables, reads and writes; endpoints are reported. */
export const repoMeetsBar = (s: RepoScore): boolean =>
  (["table", "read", "write"] as const).every((k) => kindMeetsBar(s[k]));

export function renderRepo(name: string, s: RepoScore, runs: number, identical: boolean): string {
  const lines = [
    `${name}: ${repoMeetsBar(s) ? "pass" : "miss"} (${runs} run${runs === 1 ? "" : "s"}, ${identical ? "identical" : "NOT identical"})`,
  ];
  for (const k of KINDS) {
    const x = s[k];
    const loose = x.looseRecall && x.missed.length > 0 ? `, loose recall ${show(x.looseRecall)}` : "";
    lines.push(
      `  ${k.padEnd(8)} labels ${x.labeled}, predicted ${x.predicted}: recall ${show(x.recall)}, precision ${show(x.precision)}${loose}`,
    );
  }
  return lines.join("\n");
}

/** The recipe text, or null when the file does not exist. A file that exists and cannot be read is an error naming it. */
export function readRecipe(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`${path}: cannot read the recipe file: ${(err as Error).message}`);
  }
}

/** One line for a labeled repo that has no recipe. */
export const renderSkipped = (name: string): string =>
  `${name}: no recipe, not measured (see pnpm eval:recipe-gen)`;

/** The summary: how many repos were measured and how many were not, by name in a stable order. */
export function renderSummary(measured: readonly string[], skipped: readonly string[]): string {
  const list = (names: readonly string[]) => (names.length > 0 ? ` (${[...names].sort().join(", ")})` : "");
  return `summary: ${measured.length} measured${list(measured)}, ${skipped.length} not measured, no recipe${list(skipped)}`;
}

/** Exit code from the measured repos only: 0 when all meet the Bar, 1 when none was measured or one is below it. */
export function exitCodeFor(scores: readonly RepoScore[]): number {
  return scores.length > 0 && scores.every(repoMeetsBar) ? 0 : 1;
}

export function parseArgs(argv: string[]): { only: string[]; runs: number; json?: string; report?: string } {
  const only: string[] = [];
  let runs = 1;
  let json: string | undefined;
  let report: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--runs") runs = Number(argv[++i]);
    else if (a === "--json") json = argv[++i];
    else if (a === "--report") report = argv[++i];
    else if (a === "--only") {
      while (argv[i + 1] && !argv[i + 1]?.startsWith("--")) only.push(argv[++i] as string);
    } else throw new InputError(`unknown argument ${a}`);
  }
  if (!Number.isInteger(runs) || runs < 1) throw new InputError("--runs takes a whole number of 1 or more");
  return { only, runs, json, report };
}

export interface RunEnv {
  repos: Repo[];
  labelsDir: string;
  recipesDir: string;
  out: (text: string) => void;
  err: (text: string) => void;
}

/** The whole run with its inputs and outputs passed in; returns the exit code and never exits the process. */
export async function run(argv: string[], env: RunEnv): Promise<number> {
  const { repos, labelsDir, recipesDir } = env;
  try {
    const args = parseArgs(argv);
    const names = repos
      .filter((r) => existsSync(join(labelsDir, `${r.name}.labels.json`)))
      .map((r) => r.name);
    for (const n of args.only) if (!names.includes(n)) throw new InputError(`no labels for ${n}`);
    const out: Record<string, { score: RepoScore; runs: number; identical: boolean; sha: string }> = {};
    const text: string[] = [];
    const skipped: string[] = [];
    const scores: RepoScore[] = [];
    const recipePath = (n: string) => join(recipesDir, `${n}.recipe.json`);
    // A missing file (a dangling symlink included) is no recipe; any other read failure is an error naming the file.
    for (const n of args.only)
      if (readRecipe(recipePath(n)) === null)
        throw new Error(`${n}: no recipe at ${recipePath(n)}, it is not measured by this script`);
    for (const name of names.filter((n) => args.only.length === 0 || args.only.includes(n))) {
      const repo = repos.find((r) => r.name === name) as (typeof repos)[number];
      const recipe = readRecipe(recipePath(name));
      if (recipe === null) {
        skipped.push(name);
        text.push(renderSkipped(name));
        continue;
      }
      const loaded = parseRecipe(recipe);
      if (!loaded.recipe) throw new Error(`${recipePath(name)}: ${loaded.errors.join("; ")}`);
      const labels = readJson(join(labelsDir, `${name}.labels.json`), labelsSchema, "labels file");
      if (labels.sha !== repo.sha)
        throw new InputError(`${name}: labels are for ${labels.sha}, repos.json pins ${repo.sha}`);
      const dir = targetDir(repo);
      if (!existsSync(dir)) throw new InputError(`${dir} is missing; run pnpm eval:clone --only ${name}`);
      const head = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      if (head !== repo.sha) throw new InputError(`${dir} is at ${head}, not ${repo.sha}`);
      const hashes = new Set<string>();
      let entries: RecipeNodeEntry[] = [];
      for (let i = 0; i < args.runs; i++) {
        const nodes = await listRecipeNodes(resolvePaths(dir), recipe, { limit: Number.MAX_SAFE_INTEGER });
        hashes.add(createHash("sha256").update(JSON.stringify(nodes.entries)).digest("hex"));
        entries = nodes.entries;
      }
      const score = scoreRecipe(labels, entries);
      scores.push(score);
      out[name] = { score, runs: args.runs, identical: hashes.size === 1, sha: repo.sha };
      text.push(renderRepo(`${name}@${repo.sha.slice(0, 7)}`, score, args.runs, hashes.size === 1));
    }
    const measured = Object.keys(out);
    text.push(renderSummary(measured, skipped));
    if (measured.length === 0) text.push("no labeled repository has a recipe: nothing was measured");
    const report = `${text.join("\n")}\n`;
    env.out(report);
    if (args.report) writeFileSync(resolve(args.report), report);
    if (args.json)
      writeFileSync(
        resolve(args.json),
        `${JSON.stringify({ measured: out, skipped: [...skipped].sort() }, null, 2)}\n`,
      );
    return exitCodeFor(scores);
  } catch (err) {
    env.err(`${(err as Error).message}\n`);
    return err instanceof InputError || err instanceof z.ZodError ? 2 : 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = await run(process.argv.slice(2), {
    repos: readRepos(),
    labelsDir: join(repoRoot, "evals/recipes"),
    recipesDir: join(repoRoot, "docs/recipes"),
    out: (t) => process.stdout.write(t),
    err: (t) => process.stderr.write(t),
  });
}
