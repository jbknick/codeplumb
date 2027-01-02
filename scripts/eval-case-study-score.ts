// Pure parts of the case-study harness (`pnpm eval:case-study`): the repos file schema, the metrics read from a
// graph dump, ground-truth recall, the numeric rubric and the comparison of two runs. No file system, no git.
import { z } from "zod";

const sha = z.string().regex(/^[0-9a-f]{40}$/, "sha must be 40 lowercase hex characters");

/** A name that is one directory below its parent: no separator, not `.` or `..`, so removing it stays inside. */
export const isPlainName = (s: string): boolean => /^[A-Za-z0-9._-]+$/.test(s) && s !== "." && s !== "..";

const caseRepoSchema = z.strictObject({
  name: z
    .string()
    .regex(/^[a-z0-9._-]+$/)
    .refine(isPlainName, "name must not be . or .."),
  url: z
    .string()
    .refine((u) => u.startsWith("https://") || u.startsWith("file://"), "url must be https or file://"),
  sha,
  lang: z.array(z.enum(["ts", "go", "java", "python", "csharp", "rust", "clojure"])).min(1),
  stack: z.array(z.string().regex(/^[^A-Z\s]+$/)).min(1),
  /** `held-out`: no fix was ever tuned on this repo and it has no committed recipe. */
  role: z.enum(["study", "held-out"]),
  /** Bug-fix commits. `introducedBy` is the labeled cause: commit id prefixes or `pr:<n>` keys. */
  fixes: z.array(z.strictObject({ sha, introducedBy: z.array(z.string().min(4)).min(1).optional() })),
  recall: z
    .strictObject({
      /** Repo-relative OpenAPI JSON file; every operation in it should be an endpoint. */
      openapi: z.string().optional(),
      /** Regular expression on repo-relative paths; every matching file should declare an endpoint. */
      routeFiles: z.string().optional(),
      /** Regular expression on repo-relative paths of Prisma schemas; every `model` should be a table. */
      prismaSchemas: z.string().optional(),
    })
    .optional(),
  /** Commands (argv lists, no shell) run in the clone before `init`, such as a dependency install. */
  setup: z
    .array(z.array(z.string().min(1)).min(1))
    .max(16)
    .optional(),
});
export type CaseRepo = z.infer<typeof caseRepoSchema>;

export const caseReposSchema = z
  .strictObject({ repos: z.array(caseRepoSchema) })
  .superRefine(({ repos }, ctx) => {
    repos.forEach((r, i) => {
      const prev = repos[i - 1];
      if (prev && prev.name >= r.name)
        ctx.addIssue({
          code: "custom",
          message: "entries must be sorted by name, no duplicates",
          path: ["repos", i],
        });
      if (r.role === "held-out" && r.fixes.length > 0)
        ctx.addIssue({
          code: "custom",
          message: "a held-out repo has no fixes to tune on",
          path: ["repos", i],
        });
    });
  });

// ---------------------------------------------------------------------------------------------------------------------
// Graph metrics

export interface Dump {
  files: { id: string; path: string }[];
  edges: { src: string; dst: string; kind: string }[];
  adapterNodes: { id: string; kind: string; label?: string; fileId?: string }[];
}

export interface GraphMetrics {
  endpoints: number;
  endpointsWithHandler: number;
  endpointsReachingTable: number;
  tables: number;
  routes: number;
}

/** The kinds a downward trace follows (`packages/core/src/trace.ts`). */
const DOWN = new Set(["serves", "requests", "handles", "calls", "renders", "uses_hook", "reads", "writes"]);
const MAX_DEPTH = 7;
const MAX_VISITED = 2000;

export function graphMetrics(dump: Dump): GraphMetrics {
  const out = new Map<string, string[]>();
  const handled = new Set<string>();
  for (const e of dump.edges) {
    if (!DOWN.has(e.kind)) continue;
    if (e.kind === "handles") handled.add(e.src);
    const list = out.get(e.src);
    if (list) list.push(e.dst);
    else out.set(e.src, [e.dst]);
  }
  const tables = new Set(dump.adapterNodes.filter((n) => n.kind === "table").map((n) => n.id));
  const endpoints = dump.adapterNodes.filter((n) => n.kind === "endpoint");
  let reaching = 0;
  for (const ep of endpoints) {
    const seen = new Set([ep.id]);
    let frontier = [ep.id];
    let found = false;
    for (
      let depth = 0;
      depth < MAX_DEPTH && frontier.length > 0 && !found && seen.size < MAX_VISITED;
      depth++
    ) {
      const next: string[] = [];
      for (const id of frontier) {
        for (const dst of out.get(id) ?? []) {
          if (seen.has(dst)) continue;
          if (tables.has(dst)) found = true;
          seen.add(dst);
          next.push(dst);
        }
      }
      frontier = next;
    }
    if (found) reaching++;
  }
  return {
    endpoints: endpoints.length,
    endpointsWithHandler: endpoints.filter((e) => handled.has(e.id)).length,
    endpointsReachingTable: reaching,
    tables: tables.size,
    routes: dump.adapterNodes.filter((n) => n.kind === "route").length,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Ground truth

export interface Recall {
  found: number;
  expected: number;
}

/** `GET /users/:id/` and `get /users/{userId}` are the same operation. */
export function normalizeOperation(label: string): string {
  const at = label.indexOf(" ");
  const method = label.slice(0, at).toUpperCase();
  const path = label
    .slice(at + 1)
    .replace(/\{[^}/]+\}|:[A-Za-z_][A-Za-z0-9_]*|\[[^\]/]+\]/g, "{}")
    .replace(/\/+$/, "");
  return `${method} ${path || "/"}`;
}

const HTTP = ["get", "put", "post", "delete", "patch", "head", "options"];

/** Operations of an OpenAPI document found among the endpoint labels; a label may carry a mount prefix the spec lacks. */
export function openapiRecall(spec: unknown, endpointLabels: string[]): Recall {
  const paths = (spec as { paths?: Record<string, Record<string, unknown>> }).paths ?? {};
  const have = endpointLabels.map(normalizeOperation);
  let expected = 0;
  let found = 0;
  for (const [path, item] of Object.entries(paths)) {
    for (const method of HTTP) {
      if (!(method in item)) continue;
      expected++;
      const want = normalizeOperation(`${method} ${path}`);
      const [m, p] = [want.slice(0, want.indexOf(" ")), want.slice(want.indexOf(" ") + 1)];
      if (have.some((h) => h === want || (h.startsWith(`${m} `) && h.endsWith(p)))) found++;
    }
  }
  return { found, expected };
}

/** Files matching `pattern` that declare at least one endpoint. */
export function routeFileRecall(dump: Dump, pattern: string): Recall {
  const re = new RegExp(pattern);
  const withEndpoint = new Set(dump.adapterNodes.filter((n) => n.kind === "endpoint").map((n) => n.fileId));
  const files = dump.files.filter((f) => re.test(f.path));
  return { found: files.filter((f) => withEndpoint.has(f.id)).length, expected: files.length };
}

/** `model X {` declarations of Prisma schema texts against the number of tables. */
export function prismaRecall(schemas: string[], tables: number): Recall {
  const expected = schemas.reduce((n, s) => n + (s.match(/^model\s+\w+\s*\{/gm)?.length ?? 0), 0);
  return { found: Math.min(tables, expected), expected };
}

const TEST_PATH =
  /(^|\/)(__tests__|tests?|e2e|spec)\/|[._-](test|spec)\.[a-z]+$|(^|\/)test_[^/]+\.py$|_test\.(go|py)$/;
const NON_TEST_PATH =
  /(^|\/)(__mocks__|mocks?|fixtures?)\/|[._-](mock|mocks|fixture|fixtures|stub|stubs|helper|helpers)\.[a-z]+$/i;
export const isTestPath = (p: string): boolean => TEST_PATH.test(p) && !NON_TEST_PATH.test(p);

/** A labeled cause matches a lead by commit id prefix or by its `pr:<n>` key. */
export function originHit(labels: string[], lead: { key?: string; sha?: string } | undefined): boolean {
  if (!lead) return false;
  return labels.some((l) => l === lead.key || (lead.sha?.startsWith(l) ?? false));
}

// ---------------------------------------------------------------------------------------------------------------------
// Result of one repo and the rubric

export interface FixResult {
  sha: string;
  reviewMs: number | null;
  risk: number | null;
  testsSelected: number | null;
  testsTotal: number | null;
  testCommand: string | null;
  /** Share of the test files the fix itself changed that the selection holds; null when it changed none. */
  touchedTestsSelected: number | null;
  originTop: string | null;
  /** Null when the fix has no labeled cause. */
  originHit: boolean | null;
}

export interface RepoResult {
  name: string;
  role: "study" | "held-out";
  files: number;
  coldIndexMs: number | null;
  peakRssMb: number | null;
  parseErrors: number | null;
  /** One entry per language the run reported: `ok`, `missing`, `failed`, ... */
  precise: Record<string, string>;
  outOfBox: GraphMetrics | null;
  withRecipe: GraphMetrics | null;
  /** `failed`: the repo has a recipe and it gave no graph. Absent in runs saved before this field. */
  recipe?: "none" | "adopted" | "failed";
  recipeRules: { total: number; stale: number } | null;
  recall: Record<string, Recall>;
  fixes: FixResult[];
  hookMs: { first: number; later: number } | null;
  duplicates: { groups: number; lines: number; labelled: number; correct: number } | null;
  errors: string[];
}

/** Null: not measured in this run. */
export interface Scores {
  precision: number | null;
  vertical: number | null;
  verticalOutOfBox: number;
  speed: number | null;
  actionability: number | null;
}

const band = (v: number, cuts: [number, number, number, number]): number =>
  v >= cuts[0] ? 5 : v >= cuts[1] ? 4 : v >= cuts[2] ? 3 : v >= cuts[3] ? 2 : 1;
const clamp = (n: number): number => Math.max(1, Math.min(5, n));
function verticalScore(g: GraphMetrics | null): number {
  if (!g || g.endpoints === 0) return 1;
  const handler = g.endpointsWithHandler / g.endpoints;
  // With no tables in the code there is nothing to reach: handlers alone earn at most a 3.
  if (g.tables === 0) return Math.min(3, band(handler, [0.9, 0.9, 0.5, 0.25]));
  return band(handler * 0.4 + (g.endpointsReachingTable / g.endpoints) * 0.6, [0.9, 0.75, 0.5, 0.25]);
}

/** The rubric of `evals/case-studies/README.md`. Every number comes from the run, none from the person who ran it. */
export function score(r: RepoResult): Scores {
  const recalls = Object.values(r.recall).filter((x) => x.expected > 0);
  const recall = recalls.length
    ? recalls.reduce((n, x) => n + x.found / x.expected, 0) / recalls.length
    : null;
  let precision = recall === null ? 3 : band(recall, [0.98, 0.9, 0.75, 0.5]);
  if (Object.values(r.precise).some((s) => s !== "ok")) precision--;
  if (r.parseErrors !== null && r.files > 0 && r.parseErrors / r.files > 0.01) precision--;
  if (r.duplicates && r.duplicates.labelled >= 10 && r.duplicates.correct / r.duplicates.labelled < 0.9)
    precision--;

  let speed: number | null;
  if (r.coldIndexMs === null) speed = 1;
  else if (!r.hookMs) speed = null;
  else {
    const perK = r.coldIndexMs / 1000 / Math.max(1, r.files / 1000);
    const hook = Math.max(r.hookMs.first, r.hookMs.later);
    speed =
      perK <= 15 && hook <= 500 ? 5 : perK <= 30 && hook <= 1000 ? 4 : perK <= 60 && hook <= 1500 ? 3 : 2;
  }

  let actionability = 3;
  const ratios = r.fixes.flatMap((f) =>
    f.testsSelected !== null && f.testsTotal ? [f.testsSelected / f.testsTotal] : [],
  );
  // The widest selection counts: one fix that runs most of the suite is what a developer remembers.
  const ratio = ratios.length ? Math.max(...ratios) : null;
  if (ratio !== null) actionability = ratio <= 0.1 ? 5 : ratio <= 0.25 ? 4 : ratio <= 0.5 ? 3 : 2;
  if (r.fixes.some((f) => f.touchedTestsSelected !== null && f.touchedTestsSelected < 1))
    actionability = Math.min(actionability, 2);
  if (r.fixes.some((f) => f.testsSelected !== null && f.testsSelected > 0 && !f.testCommand)) actionability--;
  const labelled = r.fixes.filter((f) => f.originHit !== null);
  if (labelled.length > 0 && labelled.filter((f) => f.originHit).length / labelled.length < 0.5)
    actionability--;

  // A recipe that failed leaves a no-recipe graph behind: nothing read from it compares with a with-recipe run.
  const failed = recipeFailed(r);
  const tested = r.fixes.some((f) => f.testsSelected !== null);
  return {
    precision: failed ? null : clamp(precision),
    vertical: failed ? null : verticalScore(r.withRecipe ?? r.outOfBox),
    verticalOutOfBox: verticalScore(r.outOfBox),
    speed: speed === null ? null : clamp(speed),
    actionability: failed || !tested ? null : clamp(actionability),
  };
}

const recipeFailed = (r: RepoResult): boolean =>
  r.recipe ? r.recipe === "failed" : r.withRecipe === null && r.errors.some((e) => e.startsWith("recipe: "));

// ---------------------------------------------------------------------------------------------------------------------
// Report and comparison

export interface Summary {
  label: string;
  cli: string;
  cliVersion: string;
  machine: string;
  repos: (RepoResult & { scores: Scores })[];
}

const frac = (a: number, b: number): string => (b === 0 ? "-" : `${a}/${b}`);
const num = (n: number | null): string => (n === null ? "-" : `${n}`);
const secs = (ms: number | null): string => (ms === null ? "failed" : `${(ms / 1000).toFixed(1)} s`);

export function markdown(s: Summary): string {
  const lines = [
    `# Case-study run: ${s.label}`,
    "",
    `CLI ${s.cliVersion} (\`${s.cli}\`) on ${s.machine}.`,
    "",
    "| Repo | Role | Files | Cold index | Peak | Endpoints with handler (no recipe) | with recipe | Reach a table | Hook | Tests selected | P | V | V0 | S | A |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const r of s.repos) {
    const g = r.withRecipe;
    const o = r.outOfBox;
    lines.push(
      `| ${r.name} | ${r.role} | ${r.files} | ${secs(r.coldIndexMs)} | ${r.peakRssMb === null ? "-" : `${r.peakRssMb} MB`} | ${o ? frac(o.endpointsWithHandler, o.endpoints) : "-"} | ${g ? frac(g.endpointsWithHandler, g.endpoints) : "-"} | ${g ? frac(g.endpointsReachingTable, g.endpoints) : o ? frac(o.endpointsReachingTable, o.endpoints) : "-"} | ${r.hookMs ? `${Math.max(r.hookMs.first, r.hookMs.later)} ms` : "-"} | ${r.fixes.map((f) => (f.testsSelected === null ? "-" : frac(f.testsSelected, f.testsTotal ?? 0))).join(", ") || "-"} | ${num(r.scores.precision)} | ${num(r.scores.vertical)} | ${r.scores.verticalOutOfBox} | ${num(r.scores.speed)} | ${num(r.scores.actionability)} |`,
    );
  }
  lines.push(
    "",
    "P precision and recall, V vertical completeness, V0 the same with no recipe, S speed, A actionability. A score of - was not measured.",
  );
  const errors = s.repos.flatMap((r) => r.errors.map((e) => `- ${r.name}: ${e}`));
  if (errors.length) lines.push("", "## Errors", "", ...errors);
  return `${lines.join("\n")}\n`;
}

/** What `--compare` reads of a saved summary; runs saved by an older harness lack newer fields. */
export const baselineSchema = z.looseObject({
  label: z.string(),
  repos: z.array(
    z.looseObject({ name: z.string(), fixes: z.array(z.looseObject({})), errors: z.array(z.string()) }),
  ),
});

/** Why a run cannot be compared with this baseline, known before any repo runs; null when it can. */
export function baselineProblem(
  baseline: { label: string; repos: { name: string }[] },
  label: string,
  repos: string[],
): string | null {
  if (baseline.label === label) return `the baseline has this run's own label ${label}`;
  if (!baseline.repos.some((b) => repos.includes(b.name))) return "the baseline has none of the repos to run";
  return null;
}

export interface Regression {
  repo: string;
  metric: string;
  before: number;
  /** Null: measured before, not measured now. */
  after: number | null;
}

export interface Comparison {
  regressions: Regression[];
  /** Scores the baseline did not measure, so nothing is said about them. */
  skipped: { repo: string; metric: string }[];
  notInBaseline: string[];
}

/**
 * What got worse from `before` to `after`: a score that fell, lost endpoints or table reach, a time 25% slower, or
 * something measured before and not now. Scores are computed again from both runs' numbers by this rubric.
 */
export function compare(before: Summary, after: Summary): Comparison {
  const out: Comparison = { regressions: [], skipped: [], notInBaseline: [] };
  for (const a of after.repos) {
    const b = before.repos.find((x) => x.name === a.name);
    if (!b) {
      out.notInBaseline.push(a.name);
      continue;
    }
    const worse = (metric: string, x: number, y: number | null) =>
      out.regressions.push({ repo: a.name, metric, before: x, after: y });
    const add = (
      metric: string,
      x: number | null | undefined,
      y: number | null | undefined,
      slower = false,
    ) => {
      if (x == null || y == null) return;
      if (slower ? y > x * 1.25 && y - x > 250 : y < x) worse(metric, x, y);
    };
    const was = score(b);
    const now = score(a);
    for (const k of Object.keys(now) as (keyof Scores)[]) {
      const x = was[k];
      const y = now[k];
      if (x === null) out.skipped.push({ repo: a.name, metric: `score.${k}` });
      else if (y === null || y < x) worse(`score.${k}`, x, y);
    }
    for (const phase of ["outOfBox", "withRecipe"] as const) {
      add(`${phase}.endpointsWithHandler`, b[phase]?.endpointsWithHandler, a[phase]?.endpointsWithHandler);
      add(
        `${phase}.endpointsReachingTable`,
        b[phase]?.endpointsReachingTable,
        a[phase]?.endpointsReachingTable,
      );
      add(`${phase}.tables`, b[phase]?.tables, a[phase]?.tables);
    }
    add("coldIndexMs", b.coldIndexMs, a.coldIndexMs, true);
    add(
      "hookMs",
      b.hookMs && Math.max(b.hookMs.first, b.hookMs.later),
      a.hookMs && Math.max(a.hookMs.first, a.hookMs.later),
      true,
    );
    if (b.coldIndexMs !== null && a.coldIndexMs === null) worse("coldIndexMs", b.coldIndexMs, null);
    // One failed call can leave every score as it was.
    for (const old of b.fixes) {
      const fix = a.fixes.find((f) => f.sha === old.sha);
      const name = `fix ${old.sha.slice(0, 9)}`;
      if (old.reviewMs !== null && fix?.reviewMs == null) worse(`${name}.review`, old.reviewMs, null);
      if (old.testsSelected !== null && fix?.testsSelected == null)
        worse(`${name}.tests`, old.testsSelected, null);
      if (old.originHit !== null && fix?.originHit == null)
        worse(`${name}.origin`, Number(old.originHit), null);
    }
  }
  return out;
}
