// pnpm eval:recipe-gate [--origin template|model|human] [--only <fixture>...] [--json <file>] [--report <file>]
//                       [--emit-reviewer-set <file>] [--reviewer-results <file>]
// Does the recipe gate (alone, and with the model reviewer) stop bad rules and pass good ones? (spec section 13, #103)
// Good set: every rule of the reference recipes committed in `fixtures/` (the recipes of `docs/recipes/` belong to
// pinned clones that are not part of the checkout, so they are not run here). Bad set: the deterministic mutations of
// `evals/recipes/mutations.ts`, each a pure function of one rule. A rule is gated inside its whole recipe (a rule can
// need another's routers) with `runGate`, for that rule only; `move-repo` runs the rule in a fixture that does not use
// its stack. Bar (proposal D7): at least 90% of the bad rules stopped, at least 90% of the good rules passed, and no
// approved bad rule that takes the precision of its repo under 95% (that part needs labels and the reviewer: not
// measured here). The gate is never changed to meet the Bar; the verdict says whether it does.
// Gate-only numbers need no model and no network. Reviewer numbers need the headless worker and are produced by hand:
//   1. `--emit-reviewer-set <file>` writes the rules that passed the gate (good and bad, with their fixture and
//      mutation) as JSON.
//   2. Submit each as a draft and review it with `codeplumb recipe work --headless` (3 runs, at most 60 reviewer
//      items and 400,000 tokens in all, 90 minutes), and write `[{ "key": "<key of the set>", "state":
//      "approved" | "rejected" | "draft", "tokens": <n> }]` per run, in a file.
//   3. `--reviewer-results <file>` merges it and prints the gate-plus-reviewer table.
// Exit 0: the eval ran. 1: a step failed. 2: invalid input.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { MUTATION_KINDS, MUTATIONS, type MutationKind, type Rule } from "../evals/recipes/mutations.js";
import { type GateName, resolvePaths, runGate } from "../packages/core/src/index.js";
import { InputError, readJson } from "./eval-lib.js";
import { atLeast, type Frac, frac, show } from "./eval-packs-score.js";

export const BAR = { stopped: 90, passed: 90 } as const;

export type Lang = "ts" | "go";
export interface RecipeRepo {
  /** Fixture name under `fixtures/`. */
  fixture: string;
  lang: Lang;
}
/** The reference recipes committed with the fixtures. `adapters` holds every TypeScript template rule; `linking`, `pnpm-turbo` and `linking-repos/*` repeat subsets of it and are left out. */
export const REPOS: readonly RecipeRepo[] = [
  { fixture: "adapters", lang: "ts" },
  { fixture: "go-recipes/chi", lang: "go" },
  { fixture: "go-recipes/nethttp", lang: "go" },
  { fixture: "go-recipes/gin", lang: "go" },
  { fixture: "go-recipes/sql", lang: "go" },
];
/** A fixture that does not use the stack of the rules of the language. */
export const ALIEN: Record<Lang, string> = { ts: "go-basic", go: "single-pkg" };

export type Origin = "template" | "model" | "human";

export interface Outcome {
  fixture: string;
  rule: string;
  /** `good` for the unchanged rule. */
  kind: "good" | MutationKind;
  passed: boolean;
  failed: GateName[];
}

export interface Row {
  total: number;
  /** Good: passed. Bad: stopped (the gate failed). */
  ok: number;
  /** Gates that stopped the bad rules, with counts. */
  by: Record<string, number>;
}
export type Summary = Record<"good" | "bad" | MutationKind, Row>;

const emptyRow = (): Row => ({ total: 0, ok: 0, by: {} });

/** Rolls outcomes up: `good`, all `bad` ones, and each mutation kind. Pure. */
export function summarize(outcomes: readonly Outcome[]): Summary {
  const s = Object.fromEntries(
    (["good", "bad", ...MUTATION_KINDS] as const).map((k) => [k, emptyRow()]),
  ) as Summary;
  for (const o of outcomes) {
    const rows = o.kind === "good" ? [s.good] : [s.bad, s[o.kind]];
    for (const r of rows) {
      r.total++;
      if (o.kind === "good" ? o.passed : !o.passed) r.ok++;
      if (o.kind !== "good" && !o.passed) for (const g of o.failed) r.by[g] = (r.by[g] ?? 0) + 1;
    }
  }
  return s;
}

export const share = (r: Row): Frac => frac(r.ok, r.total);

export interface Verdict {
  stopped: Frac;
  passed: Frac;
  meetsBar: boolean;
}

/** The Bar on the gate alone (the precision clause needs the reviewer and labels). Pure. */
export function verdict(s: Summary): Verdict {
  const stopped = share(s.bad);
  const passed = share(s.good);
  return {
    stopped,
    passed,
    meetsBar: atLeast(stopped, BAR.stopped) && atLeast(passed, BAR.passed),
  };
}

export function render(s: Summary, v: Verdict, origin: Origin): string {
  const lines = [
    `Gate alone (origin ${origin}, ${s.good.total} good rules, ${s.bad.total} bad rules)`,
    `  good rules passed:  ${show(v.passed)}  (bar ${BAR.passed}%)`,
    `  bad rules stopped:  ${show(v.stopped)}  (bar ${BAR.stopped}%)`,
    "  by mutation kind (bad rules stopped / bad rules, gates that stopped them):",
  ];
  for (const k of MUTATION_KINDS) {
    const r = s[k];
    const gates = Object.entries(r.by)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([g, n]) => `${g} ${n}`)
      .join(", ");
    lines.push(`    ${k.padEnd(16)} ${show(share(r)).padEnd(16)} ${gates}`);
  }
  lines.push(
    `Verdict (gate alone): ${v.meetsBar ? "meets" : "does not meet"} the D7 bar on stopped and passed shares.`,
    "Precision clause (no approved bad rule under 95% precision): not measured (needs labels and the reviewer).",
  );
  return lines.join("\n");
}

type Json = Record<string, unknown>;
const rulesOf = (recipe: Json): Json[] => recipe.rules as Json[];
const withRule = (recipe: Json, id: string, rule: Rule): string =>
  JSON.stringify({ ...recipe, rules: rulesOf(recipe).map((r) => (r.id === id ? rule : r)) });

export interface Candidate {
  key: string;
  fixture: string;
  /** The fixture the recipe runs in (the alien one for `move-repo`). */
  runIn: string;
  rule: string;
  kind: Outcome["kind"];
  text: string;
}

/** Every good rule and every applicable mutation of it, as the recipe text to gate. Pure given the recipes. */
export function candidates(recipes: Record<string, Json>): Candidate[] {
  const out: Candidate[] = [];
  for (const repo of REPOS) {
    const recipe = recipes[repo.fixture];
    if (!recipe) continue;
    for (const rule of rulesOf(recipe)) {
      const id = rule.id as string;
      out.push({
        key: `${repo.fixture}|${id}|good`,
        fixture: repo.fixture,
        runIn: repo.fixture,
        rule: id,
        kind: "good",
        text: JSON.stringify(recipe),
      });
      for (const m of MUTATIONS) {
        const mutated = m.apply(rule);
        if (!mutated) continue;
        out.push({
          key: `${repo.fixture}|${id}|${m.kind}`,
          fixture: repo.fixture,
          runIn: m.moveRepo ? ALIEN[repo.lang] : repo.fixture,
          rule: id,
          kind: m.kind,
          text: withRule(recipe, id, mutated),
        });
      }
    }
  }
  return out;
}

const fixturesRoot = resolve(import.meta.dirname, "../fixtures");
export const readRecipe = (fixture: string): Json =>
  JSON.parse(readFileSync(join(fixturesRoot, fixture, ".codeplumb/recipe.json"), "utf8")) as Json;

export interface Materialized {
  dir: string;
  cleanup(): Promise<void>;
}
export type Materialize = (fixture: string) => Promise<Materialized>;

/** Gates every candidate. `materialize` copies a fixture into a git repo (the core test helper). */
export async function runCandidates(
  list: readonly Candidate[],
  origin: Origin,
  materialize: Materialize,
): Promise<Outcome[]> {
  const data = mkdtempSync(join(tmpdir(), "codeplumb-recipe-gate-"));
  const dirs = new Map<string, Materialized>();
  const outcomes: Outcome[] = [];
  try {
    for (const c of list) {
      let fx = dirs.get(c.runIn);
      if (!fx) {
        fx = await materialize(c.runIn);
        dirs.set(c.runIn, fx);
      }
      const paths = resolvePaths(fx.dir, { HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data });
      const report = await runGate(paths, c.text, { origin, minMatches: 2, ruleIds: [c.rule] });
      const r = report.rules.find((x) => x.id === c.rule);
      outcomes.push({
        fixture: c.fixture,
        rule: c.rule,
        kind: c.kind,
        passed: r?.passed ?? false,
        failed: r?.failed ?? ["schema"],
      });
    }
  } finally {
    for (const fx of dirs.values()) await fx.cleanup();
    rmSync(data, { recursive: true, force: true });
  }
  return outcomes;
}

const reviewerResult = z.strictObject({
  key: z.string(),
  state: z.enum(["approved", "rejected", "draft"]),
  tokens: z.number().int().nonnegative().optional(),
});
export const reviewerFile = z.array(z.array(reviewerResult)).or(z.array(reviewerResult));

/**
 * Gate plus reviewer, from runs of the headless worker. A rule stays if the gate failed it, or if the reviewer left it
 * unapproved; a bad rule is stopped when either stopped it, a good rule passes when the gate passed it and the reviewer
 * approved it in the run. Returns one summary per run. Pure.
 */
export function withReviewer(
  outcomes: readonly Outcome[],
  runs: readonly { key: string; state: "approved" | "rejected" | "draft"; tokens?: number }[][],
): { summaries: Summary[]; tokens: number } {
  const keyOf = (o: Outcome) => `${o.fixture}|${o.rule}|${o.kind}`;
  let tokens = 0;
  const summaries = runs.map((run) => {
    const state = new Map(run.map((r) => [r.key, r.state]));
    for (const r of run) tokens += r.tokens ?? 0;
    return summarize(
      outcomes.map((o) =>
        o.passed ? { ...o, passed: state.get(keyOf(o)) === "approved", failed: ["schema" as GateName] } : o,
      ),
    );
  });
  return { summaries, tokens };
}

export function parseArgs(argv: string[]): {
  origin: Origin;
  only: string[];
  json?: string;
  report?: string;
  emitReviewerSet?: string;
  reviewerResults?: string;
} {
  const out: ReturnType<typeof parseArgs> = { origin: "template", only: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--origin") {
      const v = argv[++i];
      if (v !== "template" && v !== "model" && v !== "human")
        throw new InputError("--origin takes template, model or human");
      out.origin = v;
    } else if (a === "--json") out.json = argv[++i];
    else if (a === "--report") out.report = argv[++i];
    else if (a === "--emit-reviewer-set") out.emitReviewerSet = argv[++i];
    else if (a === "--reviewer-results") out.reviewerResults = argv[++i];
    else if (a === "--only") {
      while (argv[i + 1] && !argv[i + 1]?.startsWith("--")) out.only.push(argv[++i] as string);
    } else throw new InputError(`unknown argument ${a}`);
  }
  return out;
}

async function main(): Promise<number> {
  try {
    const args = parseArgs(process.argv.slice(2));
    for (const n of args.only)
      if (!REPOS.some((r) => r.fixture === n)) throw new InputError(`no recipe fixture ${n}`);
    const helperPath = "../packages/core/test/helpers/fixture.js";
    const { materializeFixture } = (await import(/* @vite-ignore */ helperPath)) as {
      materializeFixture: Materialize;
    };
    const recipes: Record<string, Json> = {};
    for (const r of REPOS)
      if (args.only.length === 0 || args.only.includes(r.fixture)) recipes[r.fixture] = readRecipe(r.fixture);
    const list = candidates(recipes);
    const outcomes = await runCandidates(list, args.origin, materializeFixture);
    const s = summarize(outcomes);
    const v = verdict(s);
    let text = `${render(s, v, args.origin)}\n`;
    if (args.reviewerResults) {
      const runs = readJson(args.reviewerResults, reviewerFile, "reviewer results");
      const nested = (Array.isArray(runs[0]) ? runs : [runs]) as Parameters<typeof withReviewer>[1];
      const r = withReviewer(outcomes, nested);
      text += `Gate plus reviewer (${r.summaries.length} runs, ${r.tokens} tokens):\n`;
      r.summaries.forEach((x, i) => {
        text += `  run ${i + 1}: good approved ${show(share(x.good))}, bad stopped ${show(share(x.bad))}\n`;
        for (const k of MUTATION_KINDS) text += `    ${k.padEnd(16)} ${show(share(x[k]))}\n`;
      });
    }
    process.stdout.write(text);
    if (args.report) writeFileSync(resolve(args.report), text);
    if (args.json)
      writeFileSync(resolve(args.json), `${JSON.stringify({ outcomes, summary: s }, null, 2)}\n`);
    if (args.emitReviewerSet) {
      const passing = list
        .filter((c) => outcomes.some((o) => o.passed && `${o.fixture}|${o.rule}|${o.kind}` === c.key))
        .map((c) => ({
          key: c.key,
          fixture: c.fixture,
          runIn: c.runIn,
          rule: c.rule,
          kind: c.kind,
          recipe: JSON.parse(c.text),
        }));
      writeFileSync(resolve(args.emitReviewerSet), `${JSON.stringify(passing, null, 2)}\n`);
    }
    return 0;
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`);
    return err instanceof InputError || err instanceof z.ZodError ? 2 : 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exitCode = await main();
