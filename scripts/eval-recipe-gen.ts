// pnpm eval:recipe-gen [--only <name>...] [--role tuning|held-out|all] [--out <dir>] [--json <file>] [--report <file>]
//   [--lifecycle <file>] [--run-lifecycle <n> [--trace <file>]]
// Do init-time generated recipes reach the hand-written ones on held-out public repos? (spec section 13, #105)
// The six labeled held-out repos (`evals/recipes/<name>.labels.json`; pinned clones as in `scripts/eval-recipes.ts`,
// `pnpm eval:clone`, `$CODEPLUMB_OSS_DIR`). Nothing is written into a clone: the clone is copied to a scratch directory,
// indexed there with no recipe (precise mode off: no indexer, no network), and the data directory is a temporary one.
//
// Template-only (no model): `detect` and the template proposals of `init` run over the scratch copy, the proposed rules
// are written as `.codeplumb/recipe.json`, adopted into the lock, and `recipe check --nodes` (`listRecipeNodes`) is
// scored with `scoreRecipe` against the labels, per kind. Probe recall (no model): the share of labeled sites in a file
// that holds a probe site of the main layer (labels carry files, not lines, so a site is met at file granularity).
// Roles and leakage are data (`evals/recipes/repos.json`: `role`, `leaked`). `--role` (default held-out) picks the repos.
// A `leaked` repo (its rules in `docs/recipes/` and the templates were derived from the same fixtures) is reported on
// its own and left out of the totals. Four of the six repos carry the M9 caveat (labels written by the recipe author);
// the two of R19 (`lms-server`, `blog-api`) are blind.
//
// Full lifecycle (headless author and reviewer, `codeplumb recipe work --headless`, needs the real `claude` binary):
// not run by this script. By hand, per repo, up to 3 runs, at most 150 work items and 1,500,000 tokens in all (2
// attempts per repo, 2 hours): run `init` and the headless worker in a scratch copy, then write
//   { "<repo>": { "runs": [ { "recipe": "<path to the approved recipe.json>", "workItems": n, "modelCalls": n,
//                              "tokens": n, "attempts": n } ] } }
// and pass it as `--lifecycle <file>`: each recipe is scored as above, with cost and the agreement of the runs.
// Without it the report says "not measured (needs a model run by hand)".
// `--trace <file>` (with `--run-lifecycle`) writes one JSON line per draft work item: where it ended and why (no rule
// text, no source). Exit 0: the eval ran. 1: a step failed. 2: invalid input.
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import {
  adoptRecipe,
  type CodePlumbConfig,
  type CodePlumbPaths,
  detectAndSync,
  dismissedMetaKey,
  gapsMetaKey,
  indexRepo,
  listRecipeNodes,
  loadConfig,
  openStore,
  parseRecipe,
  pathOfFileId,
  promoteRecipe,
  proposedRecipeText,
  proposeFromTemplates,
  readRecipeList,
  resolvePaths,
  type Store,
} from "../packages/core/src/index.js";
import { InputError, readJson, readRepos, repoRoot, targetDir } from "./eval-lib.js";
import { atLeast, type Frac, frac, show } from "./eval-packs-score.js";
import {
  BAR,
  KINDS,
  type Kind,
  type Labels,
  labelsSchema,
  type RepoScore,
  scoreRecipe,
} from "./eval-recipes.js";

const sha40 = z.string().regex(/^[0-9a-f]{40}$/, "sha must be 40 lowercase hex characters");
export const ROLES = ["tuning", "held-out"] as const;
export type RoleFilter = (typeof ROLES)[number] | "all";

/**
 * `evals/recipes/repos.json`: the labeled repos with their role. `leaked`: the reference recipe and the templates come
 * from the same fixtures (#81), so template proposals are not scored in the totals.
 */
export const recipeReposSchema = z
  .strictObject({
    repos: z.array(
      z.strictObject({
        name: z.string().regex(/^[a-z0-9._-]+$/),
        url: z.string().refine((u) => u.startsWith("https://") || u.startsWith("file://")),
        sha: sha40,
        role: z.enum(ROLES),
        leaked: z.boolean().optional(),
      }),
    ),
  })
  .superRefine(({ repos }, ctx) => {
    const seen = new Set<string>();
    repos.forEach((r, i) => {
      if (seen.has(r.name))
        ctx.addIssue({ code: "custom", message: `duplicate name ${r.name}`, path: ["repos", i] });
      seen.add(r.name);
    });
  });
export type RecipeRepo = z.infer<typeof recipeReposSchema>["repos"][number];

export const recipeReposPath = join(repoRoot, "evals/recipes/repos.json");
export const readRecipeRepos = (path = recipeReposPath): RecipeRepo[] =>
  readJson(path, recipeReposSchema, "recipe repos file").repos;

/** Repos of the role (`all`: every role). Pure. */
export const reposOfRole = (repos: readonly RecipeRepo[], role: RoleFilter): RecipeRepo[] =>
  repos.filter((r) => role === "all" || r.role === role);

/** Names of the leaked repos. Pure. */
export const leakedNames = (repos: readonly RecipeRepo[]): string[] =>
  repos.filter((r) => r.leaked === true).map((r) => r.name);

/** Repos labeled without the recipe author (R19). */
export const BLIND: readonly string[] = ["lms-server", "blog-api", "backend_bm", "water-go"];
export const PROBE_BAR = 90;
export const CAPS = { workItems: 150, tokens: 1_500_000 } as const;

export interface ProbeSiteFile {
  /** Repo-relative path. */
  file: string;
  probe: string;
}

export type ProbeRecall = Record<Kind, Frac>;

/** Share of labeled sites, per kind, in a file that holds a probe site. Pure. */
export function probeRecall(labels: Labels, sites: readonly ProbeSiteFile[]): ProbeRecall {
  const files = new Set(sites.map((s) => s.file));
  const share = (list: { file: string }[]): Frac =>
    frac(list.filter((l) => files.has(l.file)).length, list.length);
  return {
    endpoint: share(labels.endpoints),
    table: share(labels.tables),
    read: share(labels.reads),
    write: share(labels.writes),
  };
}

export interface Measured {
  score: RepoScore;
  probe: ProbeRecall;
  /** Template rule ids that were adopted. */
  rules: string[];
  /** Rule ids that were proposed and not adopted. */
  dropped: string[];
  probeSites: number;
}

/** A fraction rolled up over several repos: numerators and denominators add. */
export const addFrac = (a: Frac, b: Frac): Frac => ({ n: a.n + b.n, d: a.d + b.d });
const zero: Frac = { n: 0, d: 0 };

export interface Totals {
  recall: Record<Kind, Frac>;
  precision: Record<Kind, Frac>;
  probe: ProbeRecall;
}

/** Totals over the repos whose template rules are not leaked. Pure. */
export function totals(rows: Record<string, Measured>, leaked: readonly string[]): Totals {
  const out: Totals = {
    recall: { endpoint: zero, table: zero, read: zero, write: zero },
    precision: { endpoint: zero, table: zero, read: zero, write: zero },
    probe: { endpoint: zero, table: zero, read: zero, write: zero },
  };
  for (const [name, m] of Object.entries(rows)) {
    for (const k of KINDS) {
      // Probe recall does not depend on the templates, so every repo counts.
      out.probe[k] = addFrac(out.probe[k], m.probe[k]);
      if (leaked.includes(name)) continue;
      out.recall[k] = addFrac(out.recall[k], m.score[k].recall);
      out.precision[k] = addFrac(out.precision[k], m.score[k].precision);
    }
  }
  return out;
}

const bar = (f: Frac, b: number): string =>
  `${show(f)} ${f.d > 0 && atLeast(f, b) ? "meets" : "below"} ${b}%`;

export function renderMeasured(name: string, m: Measured, leaked = false): string {
  const tag = leaked
    ? " [leaked: template rules share fixtures with the reference recipe; not in totals]"
    : "";
  const blind = BLIND.includes(name) ? " [blind labels]" : " [M9 caveat: labels by the recipe author]";
  const lines = [
    `${name}${blind}${tag}`,
    `  template rules adopted: ${m.rules.length}${m.rules.length ? ` (${m.rules.join(", ")})` : ""}; probe sites: ${m.probeSites}`,
  ];
  for (const k of KINDS) {
    const s = m.score[k];
    lines.push(
      `  ${k.padEnd(8)} labels ${s.labeled}, predicted ${s.predicted}: template-only recall ${show(s.recall)}, precision ${show(s.precision)}; probe recall ${show(m.probe[k])}`,
    );
  }
  return lines.join("\n");
}

export function renderTotals(t: Totals): string {
  const lines = [
    `Totals over repos without leaked templates (bar: recall ${BAR.recall}%, precision ${BAR.precision}%, probe recall ${PROBE_BAR}%)`,
  ];
  for (const k of KINDS)
    lines.push(
      `  ${k.padEnd(8)} template-only recall ${bar(t.recall[k], BAR.recall)}; precision ${bar(t.precision[k], BAR.precision)}; probe recall (all repos) ${bar(t.probe[k], PROBE_BAR)}`,
    );
  return lines.join("\n");
}

// ---- full lifecycle, from the file written by hand ----

const runSchema = z.strictObject({
  recipe: z.string().min(1),
  workItems: z.number().int().min(0),
  modelCalls: z.number().int().min(0),
  tokens: z.number().int().min(0),
  attempts: z.number().int().min(0),
});
export const lifecycleSchema = z.record(
  z.string(),
  z.strictObject({ runs: z.array(runSchema).min(1).max(3) }),
);
export type Lifecycle = z.infer<typeof lifecycleSchema>;

export interface LifecycleRun {
  score: RepoScore;
  /** Rule ids of the approved recipe, sorted. */
  rules: string[];
  /** Keys of every node the run predicted, sorted. */
  keys: string[];
  workItems: number;
  modelCalls: number;
  tokens: number;
  attempts: number;
}

/** Smallest overlap (intersection over union) of the predicted nodes of any two runs; 1 for one run or two empty ones. Pure. */
export function agreement(runs: readonly LifecycleRun[]): Frac {
  let worst: Frac = { n: 1, d: 1 };
  for (let i = 0; i < runs.length; i++)
    for (let j = i + 1; j < runs.length; j++) {
      const a = new Set((runs[i] as LifecycleRun).keys);
      const b = new Set((runs[j] as LifecycleRun).keys);
      const both = [...a].filter((k) => b.has(k)).length;
      const either = new Set([...a, ...b]).size;
      const f = either === 0 ? { n: 1, d: 1 } : frac(both, either);
      if (f.n * worst.d < worst.n * f.d) worst = f;
    }
  return worst;
}

export interface CostCheck {
  workItems: number;
  tokens: number;
  withinCaps: boolean;
}

/** Cost over all repos and runs against the caps. Pure. */
export function costOf(runs: readonly Pick<LifecycleRun, "workItems" | "tokens">[]): CostCheck {
  const workItems = runs.reduce((s, r) => s + r.workItems, 0);
  const tokens = runs.reduce((s, r) => s + r.tokens, 0);
  return { workItems, tokens, withinCaps: workItems <= CAPS.workItems && tokens <= CAPS.tokens };
}

export function renderLifecycle(name: string, runs: readonly LifecycleRun[]): string {
  const lines = [`${name}: full lifecycle, ${runs.length} run${runs.length === 1 ? "" : "s"}`];
  runs.forEach((r, i) => {
    lines.push(
      `  run ${i + 1}: ${r.rules.length} approved rules, ${r.workItems} work items, ${r.modelCalls} model calls, ${r.tokens} tokens, ${r.attempts} attempts (${r.rules.length ? (r.attempts / r.rules.length).toFixed(2) : "n/a"} per approved rule)`,
    );
    for (const k of KINDS)
      lines.push(
        `    ${k.padEnd(8)} recall ${show(r.score[k].recall)}, precision ${show(r.score[k].precision)}`,
      );
  });
  lines.push(`  agreement over runs (least overlap of predicted nodes): ${show(agreement(runs))}`);
  return lines.join("\n");
}

export const NOT_MEASURED = "not measured (needs a model run by hand)";

export function parseArgs(argv: string[]): {
  only: string[];
  out?: string;
  json?: string;
  report?: string;
  lifecycle?: string;
  trace?: string;
  role: RoleFilter;
  runLifecycle: number;
  lifecycleOut?: string;
  itemCap: number;
  tokenCap: number;
} {
  const only: string[] = [];
  const o: {
    out?: string;
    json?: string;
    report?: string;
    lifecycle?: string;
    lifecycleOut?: string;
    trace?: string;
  } = {};
  let role: RoleFilter = "held-out";
  let runLifecycle = 0;
  let itemCap = 20;
  let tokenCap = 250_000;
  const whole = (flag: string, v: string | undefined, min: number): number => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < min)
      throw new InputError(`${flag} takes a whole number of ${min} or more`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out") o.out = argv[++i];
    else if (a === "--json") o.json = argv[++i];
    else if (a === "--report") o.report = argv[++i];
    else if (a === "--lifecycle") o.lifecycle = argv[++i];
    else if (a === "--trace") o.trace = argv[++i];
    else if (a === "--role") {
      const v = argv[++i];
      if (v !== "tuning" && v !== "held-out" && v !== "all")
        throw new InputError("--role takes tuning, held-out or all");
      role = v;
    } else if (a === "--lifecycle-out") o.lifecycleOut = argv[++i];
    else if (a === "--run-lifecycle") runLifecycle = whole(a, argv[++i], 1);
    else if (a === "--item-cap") itemCap = whole(a, argv[++i], 1);
    else if (a === "--token-cap") tokenCap = whole(a, argv[++i], 1);
    else if (a === "--only") {
      while (argv[i + 1] && !argv[i + 1]?.startsWith("--")) only.push(argv[++i] as string);
    } else throw new InputError(`unknown argument ${a}`);
  }
  for (const [k, v] of Object.entries(o)) if (v === undefined) delete (o as Record<string, unknown>)[k];
  if (o.trace !== undefined && runLifecycle === 0) throw new InputError("--trace needs --run-lifecycle");
  return { only, role, runLifecycle, itemCap, tokenCap, ...o };
}

// ---- the trace of a lifecycle run: where each draft work item ended, and why ----

export const FINALS = [
  "approved",
  "gate_failed",
  "review_rejected",
  "cannot_express",
  "budget",
  "error",
] as const;
export type Final = (typeof FINALS)[number];

/** One line of `--trace`. Counts and names only: no rule text, no source lines, no file contents. */
export interface TraceLine {
  repo: string;
  /** The work item's target (`shape:<key>` or `explore:<workspace>`). */
  key: string;
  probe: string;
  sites: number;
  /** Author calls spent on the item. */
  attempts: number;
  final: Final;
  /** Names of the gate checks that failed on the last attempt. */
  gates: string[];
  /** The last review's verdict counts; null when no rule of the item was reviewed. */
  review: { wrong: number; unsure: number; missed: number } | null;
  /** Tokens of the author and reviewer calls made for the item. */
  tokens: number;
}

export interface TraceItem {
  id: string;
  task: string;
  target: string;
  status: string;
  attempts: number;
  lastError: string | null;
  reasons: string | null;
}
export interface TraceRule {
  ruleId: string;
  revision: number;
  state: string;
  candidate: string | null;
  review: string | null;
}
/** What `traceLines` reads: rows of the work queue and the rule store, plus what the loop measured per call. Plain data. */
export interface TraceInput {
  items: TraceItem[];
  rules: TraceRule[];
  /** Skips recorded as `cannot_express` and as `not_a_pattern`. */
  gaps: string[];
  dismissed: string[];
  /** Draft calls and tokens per work item id (draft items, and review items under their own id). */
  calls: Record<string, number>;
  tokens: Record<string, number>;
  /** Items whose call gave no answer. */
  errored: string[];
}

/** The gate name the review step reports when an approved-to-be rule failed the gate again. */
export const APPROVAL_GATE = "approval_gate";
const NAME_MAX = 120;
const safe = (v: string): string => v.replace(/[^\x20-\x7e]/g, "?").slice(0, NAME_MAX);

function reasonsOf(text: string | null): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(text ?? "{}");
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

interface ReviewJson {
  outcome?: string;
  why?: string;
  wrong?: number;
  unsure?: number;
  missed?: number;
}
const reviewOf = (text: string | null): ReviewJson | undefined => {
  if (!text) return undefined;
  const v = reasonsOf(text) as ReviewJson;
  return Object.keys(v).length > 0 ? v : undefined;
};

/** One line per draft item (task `draft` or `update`), in queue order. Pure. */
export function traceLines(repo: string, input: TraceInput): TraceLine[] {
  const out: TraceLine[] = [];
  const reviewItems = input.items.filter((i) => i.task === "review");
  for (const d of input.items.filter((i) => i.task !== "review")) {
    // The newest revision of each of the item's rules.
    const newest = new Map<string, TraceRule>();
    for (const r of input.rules)
      if (r.candidate === d.target && r.revision >= (newest.get(r.ruleId)?.revision ?? 0))
        newest.set(r.ruleId, r);
    const rules = [...newest.values()].sort((a, b) => a.ruleId.localeCompare(b.ruleId));
    const reviewed = rules
      .map((r) => ({ r, v: reviewOf(r.review) }))
      .filter((x): x is { r: TraceRule; v: ReviewJson } => x.v !== undefined);
    const last = [...reviewed].sort((a, b) => b.r.revision - a.r.revision)[0]?.v;
    const review = last
      ? { wrong: last.wrong ?? 0, unsure: last.unsure ?? 0, missed: last.missed ?? 0 }
      : null;

    const key = d.target.replace(/^(shape|explore):/, "");
    const skipped = input.gaps.includes(key) || input.dismissed.includes(key);
    const failedNames = (d.lastError ?? "")
      .split(",")
      .map((g) => g.trim())
      .filter(Boolean)
      .sort();
    const open = d.status === "pending" || d.status === "claimed";

    const ownReviewIds = reviewItems
      .filter((ri) =>
        input.rules.some((r) => r.candidate === d.target && ri.target === `rule:${r.ruleId}@${r.revision}`),
      )
      .map((ri) => ri.id);

    let final: Final;
    let gates: string[] = [];
    if (rules.some((r) => r.state === "approved")) final = "approved";
    else if (open && input.errored.includes(d.id)) final = "error";
    // A review of one of its rules gave no answer (#213).
    else if (ownReviewIds.some((id) => input.errored.includes(id))) final = "error";
    else if (d.status === "failed") {
      final = "gate_failed";
      gates = failedNames;
    } else if (rules.some((r) => r.state === "proposed" && reviewOf(r.review)?.why === "gate_failed")) {
      final = "gate_failed";
      gates = [APPROVAL_GATE];
    } else if (rules.some((r) => r.state === "proposed")) final = "budget";
    else if (open) {
      final = "budget";
      gates = failedNames;
    } else if (rules.length === 0 && skipped) final = "cannot_express";
    else if (
      rules.length > 0 &&
      rules.every((r) => r.state === "rejected" && reviewOf(r.review)?.outcome !== "draft")
    )
      final = "review_rejected";
    else final = "budget";

    // Tokens of the item's own calls and of the reviews of its rules.
    const tokens = [d.id, ...ownReviewIds].reduce((s, id) => s + (input.tokens[id] ?? 0), 0);
    const r = reasonsOf(d.reasons);
    out.push({
      repo,
      key: safe(d.target),
      probe: safe(
        typeof r.probe === "string"
          ? r.probe
          : Array.isArray(r.probes)
            ? r.probes.filter((x): x is string => typeof x === "string").join(",")
            : "",
      ),
      sites: typeof r.sites === "number" ? r.sites : Array.isArray(r.sites) ? r.sites.length : 0,
      attempts: input.calls[d.id] ?? d.attempts,
      final,
      gates,
      review,
      tokens,
    });
  }
  return out;
}

/** The queue and the rule store of one repo, as `traceLines` reads them. */
export function readTraceInput(
  store: Store,
  log: Pick<TraceInput, "calls" | "tokens" | "errored">,
): TraceInput {
  const repo = store.repo();
  const items = (
    store.db
      .prepare(
        "SELECT id, task, target, status, attempts, last_error, reasons FROM recipe_work WHERE repo = ? ORDER BY priority DESC, id",
      )
      .all(repo) as {
      id: string;
      task: string;
      target: string;
      status: string;
      attempts: number | null;
      last_error: string | null;
      reasons: string | null;
    }[]
  ).map((r) => ({
    id: r.id,
    task: r.task,
    target: r.target,
    status: r.status,
    attempts: r.attempts ?? 0,
    lastError: r.last_error,
    reasons: r.reasons,
  }));
  const rules = (
    store.db
      .prepare("SELECT rule_id, revision, state, candidate, review FROM recipe_rules WHERE repo = ?")
      .all(repo) as {
      rule_id: string;
      revision: number;
      state: string;
      candidate: string | null;
      review: string | null;
    }[]
  ).map((r) => ({
    ruleId: r.rule_id,
    revision: r.revision,
    state: r.state,
    candidate: r.candidate,
    review: r.review,
  }));
  return {
    items,
    rules,
    gaps: readRecipeList(store, gapsMetaKey(repo)),
    dismissed: readRecipeList(store, dismissedMetaKey(repo)),
    ...log,
  };
}

/** The per-repo table of the report: final state, count; failed gate checks, count. Pure. */
export function renderTrace(name: string, lines: readonly TraceLine[]): string {
  const out = [
    `${name}: ${lines.length} work item${lines.length === 1 ? "" : "s"}`,
    "  final state       count",
  ];
  for (const f of FINALS) out.push(`  ${f.padEnd(17)} ${lines.filter((l) => l.final === f).length}`);
  const gates = new Map<string, number>();
  for (const l of lines) for (const g of l.gates) gates.set(g, (gates.get(g) ?? 0) + 1);
  out.push("  failed gate check count");
  if (gates.size === 0) out.push("  (none)");
  for (const [g, n] of [...gates].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])))
    out.push(`  ${g.padEnd(23)} ${n}`);
  return out.join("\n");
}

/** One JSON object per line, newline-terminated; empty for no lines. Pure. */
export const traceText = (lines: readonly TraceLine[]): string =>
  lines.map((l) => `${JSON.stringify(l)}\n`).join("");

/** What the loop measures per call, for the trace. */
export interface LoopLog {
  calls: Record<string, number>;
  tokens: Record<string, number>;
  errored: string[];
}

// ---- the measurement ----

const nodeKeys = (entries: { kind: string; label: string; file: string }[]): string[] =>
  entries.map((e) => `${e.kind}|${e.label}|${e.file}`).sort();

/** Copies `src` to a scratch directory; returns the copy. The source is only read. */
function scratchCopy(src: string, base: string): string {
  const dest = join(base, "repo");
  cpSync(src, dest, { recursive: true, verbatimSymlinks: true });
  return dest;
}

export interface TemplateRun {
  measured: Measured;
  /** The adopted recipe and its lock, as text, for `--out`. */
  recipe: string | null;
  lock: string | null;
}

/** No-model measurement of one scratch copy: index, detect, template proposals, adopt, check --nodes, score. */
export async function measureTemplates(dir: string, labels: Labels, dataDir: string): Promise<TemplateRun> {
  const paths = resolvePaths(dir, { ...process.env, CODEPLUMB_DATA_DIR: dataDir });
  await indexRepo(paths, { layer: "main", precise: false });
  const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
  let sites: ProbeSiteFile[] = [];
  let text: string | null = null;
  let proposed: string[] = [];
  try {
    detectAndSync(store, paths);
    const p = await proposeFromTemplates(store, paths);
    proposed = Object.values(p.proposed).flat();
    text = proposedRecipeText(store);
    sites = (
      store.db
        .prepare("SELECT file_id, probe FROM recipe_sites WHERE layer = 'main' AND repo = ?")
        .all(store.repo()) as { file_id: string; probe: string }[]
    ).map((r) => ({ file: pathOfFileId(r.file_id), probe: r.probe }));
  } finally {
    store.close();
  }
  let adopted: string[] = [];
  let recipe: string | null = null;
  let lock: string | null = null;
  let entries: Awaited<ReturnType<typeof listRecipeNodes>>["entries"] = [];
  if (text) {
    mkdirSync(join(dir, ".codeplumb"), { recursive: true });
    writeFileSync(join(dir, ".codeplumb/recipe.json"), text);
    const r = await adoptRecipe(paths);
    adopted = [...r.adopted, ...r.alreadyApproved];
    const parsed = JSON.parse(text) as { rules: { id: string }[] };
    const kept = JSON.stringify({ ...parsed, rules: parsed.rules.filter((x) => adopted.includes(x.id)) });
    if (adopted.length > 0 && parseRecipe(kept).recipe) {
      recipe = `${JSON.stringify(JSON.parse(kept), null, 2)}\n`;
      lock = existsSync(join(dir, ".codeplumb/recipe.lock.json"))
        ? readFileSync(join(dir, ".codeplumb/recipe.lock.json"), "utf8")
        : null;
      entries = (await listRecipeNodes(paths, kept, { limit: Number.MAX_SAFE_INTEGER })).entries;
    }
  }
  return {
    measured: {
      score: scoreRecipe(labels, entries),
      probe: probeRecall(labels, sites),
      rules: adopted.sort(),
      dropped: proposed.filter((id) => !adopted.includes(id)).sort(),
      probeSites: sites.length,
    },
    recipe,
    lock,
  };
}

/** Scores the approved recipe of one by-hand run over a scratch copy of the clone. */
async function scoreRun(
  dir: string,
  labels: Labels,
  dataDir: string,
  run: Lifecycle[string]["runs"][number],
): Promise<LifecycleRun> {
  const text = readFileSync(resolve(run.recipe), "utf8");
  const parsed = parseRecipe(text);
  if (!parsed.recipe)
    throw new InputError(`${run.recipe} is not a valid recipe: ${parsed.errors.join("; ")}`);
  const paths = resolvePaths(dir, { ...process.env, CODEPLUMB_DATA_DIR: dataDir });
  const { entries } = await listRecipeNodes(paths, text, { limit: Number.MAX_SAFE_INTEGER });
  return {
    score: scoreRecipe(labels, entries),
    rules: parsed.recipe.rules.map((r) => r.id).sort(),
    keys: nodeKeys(entries),
    workItems: run.workItems,
    modelCalls: run.modelCalls,
    tokens: run.tokens,
    attempts: run.attempts,
  };
}

export interface HandRun {
  /** Gaps the author closed as `cannot_express`. */
  gaps: string[];
  run: LifecycleRun;
  /** Why the loop ended. */
  ended: string;
  recipeText: string | null;
  lockText: string | null;
  /** One line per draft work item (`--trace`). */
  trace: TraceLine[];
}

export interface RecipeWorkerResult {
  outcome: "no_worker" | "done";
  drafted: number;
  accepted: number;
  rejected: number;
  skipped: number;
  reviewed: number;
  approved: number;
  revised: number;
  rejectedRules: number;
  failedCalls: number;
  workers: { author?: string; reviewer?: string };
}

type Worker = (
  store: Store,
  paths: CodePlumbPaths,
  opts: { config: CodePlumbConfig; role?: "author" | "reviewer"; limit?: number },
) => Promise<RecipeWorkerResult>;

const noHeadlessWorker: Worker = async () => ({
  outcome: "no_worker",
  drafted: 0,
  accepted: 0,
  rejected: 0,
  skipped: 0,
  reviewed: 0,
  approved: 0,
  revised: 0,
  rejectedRules: 0,
  failedCalls: 0,
  workers: {},
});

const usageMark = (store: Store): number =>
  (store.db.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM usage_log").get() as { m: number }).m;

/** The item the next claim of the role takes: the pending item with the highest priority, then the lowest id. */
function nextItem(store: Store, role: "author" | "reviewer"): string | undefined {
  const tasks = role === "author" ? "('draft','update')" : "('review')";
  return (
    store.db
      .prepare(
        `SELECT id FROM recipe_work WHERE repo = ? AND status = 'pending' AND task IN ${tasks}
         ORDER BY priority DESC, id LIMIT 1`,
      )
      .get(store.repo()) as { id: string } | undefined
  )?.id;
}

export interface LoopResult {
  items: number;
  ended: string;
  log: LoopLog;
}

/**
 * Author and reviewer rounds over one store until the queue is empty, the item cap or the token cap is reached, a call
 * gives no answer, or there is no worker. With `perItem`, each call takes one item and its usage rows are booked to it,
 * for the trace. `worker` is `runRecipeWorker` unless a test passes a fake. No model call is made here.
 */
export async function runWorkerLoop(
  store: Store,
  paths: CodePlumbPaths,
  config: CodePlumbConfig,
  caps: { items: number; tokens: number },
  worker: Worker = noHeadlessWorker,
  perItem = false,
): Promise<LoopResult> {
  let items = 0;
  let ended = "queue empty";
  const log: LoopLog = { calls: {}, tokens: {}, errored: [] };
  const tokensSoFar = (): number =>
    (
      store.db.prepare("SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS t FROM usage_log").get() as {
        t: number;
      }
    ).t;
  /** Books the usage rows made since `mark` to `id`. */
  const book = (id: string | undefined, mark: number, drafts: boolean): void => {
    if (!id) return;
    const rows = store.db
      .prepare(
        "SELECT task, COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) AS t FROM usage_log WHERE id > ?",
      )
      .all(mark) as { task: string; t: number }[];
    log.tokens[id] = (log.tokens[id] ?? 0) + rows.reduce((n, r) => n + r.t, 0);
    if (drafts) log.calls[id] = (log.calls[id] ?? 0) + rows.filter((r) => r.task === "recipe.draft").length;
  };
  for (;;) {
    if (items >= caps.items) {
      ended = `item cap ${caps.items}`;
      break;
    }
    if (tokensSoFar() >= caps.tokens) {
      ended = `token cap ${caps.tokens}`;
      break;
    }
    const room = perItem ? 1 : Math.min(5, caps.items - items);
    const authorId = perItem ? nextItem(store, "author") : undefined;
    let mark = usageMark(store);
    const a = await worker(store, paths, { config, role: "author", limit: room });
    if (a.outcome === "no_worker") {
      ended = "no worker";
      break;
    }
    book(authorId, mark, true);
    if (authorId && a.failedCalls > 0) log.errored.push(authorId);
    items += a.drafted;
    const reviewId = perItem ? nextItem(store, "reviewer") : undefined;
    mark = usageMark(store);
    const r = await worker(store, paths, {
      config,
      role: "reviewer",
      limit: perItem ? 1 : Math.min(5, Math.max(1, caps.items - items)),
    });
    book(reviewId, mark, false);
    if (reviewId && r.failedCalls > 0) log.errored.push(reviewId);
    items += r.reviewed;
    if (a.failedCalls + r.failedCalls > 0) {
      ended = "a worker call gave no answer";
      break;
    }
    if (a.drafted + r.reviewed === 0) break;
  }
  return { items, ended, log };
}

/**
 * The full lifecycle over one scratch copy, with the real headless worker (`claude -p`): index with no recipe, detect,
 * template proposals, then author and reviewer rounds (`runWorkerLoop`). Then `promote`, and `recipe check --nodes` is
 * scored. Needs the signed-in `claude` binary; the tests never call it.
 */
export async function runLifecycleOnce(
  dir: string,
  labels: Labels,
  dataDir: string,
  caps: { items: number; tokens: number },
  repoName = "",
  perItem = false,
): Promise<HandRun> {
  const paths = resolvePaths(dir, { ...process.env, CODEPLUMB_DATA_DIR: dataDir });
  await indexRepo(paths, { layer: "main", precise: false });
  const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
  let items = 0;
  let ended = "queue empty";
  let gaps: string[] = [];
  let trace: TraceLine[] = [];
  try {
    detectAndSync(store, paths);
    await proposeFromTemplates(store, paths);
    const loop = await runWorkerLoop(store, paths, loadConfig(paths), caps, noHeadlessWorker, perItem);
    items = loop.items;
    ended = loop.ended;
    gaps = readRecipeList(store, gapsMetaKey(store.repo()));
    trace = traceLines(repoName, readTraceInput(store, loop.log));
  } finally {
    store.close();
  }
  const usage = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
  let modelCalls = 0;
  let tokens = 0;
  try {
    const u = usage.db
      .prepare(
        "SELECT COUNT(*) AS c, COALESCE(SUM(input_tokens + output_tokens), 0) AS t FROM usage_log WHERE source = 'worker'",
      )
      .get() as { c: number; t: number };
    modelCalls = u.c;
    tokens = u.t;
  } finally {
    usage.close();
  }
  promoteRecipe(paths);
  const recipePath = join(dir, ".codeplumb/recipe.json");
  const lockPath = join(dir, ".codeplumb/recipe.lock.json");
  const recipeText = existsSync(recipePath) ? readFileSync(recipePath, "utf8") : null;
  const lockText = existsSync(lockPath) ? readFileSync(lockPath, "utf8") : null;
  let entries: Awaited<ReturnType<typeof listRecipeNodes>>["entries"] = [];
  let rules: string[] = [];
  if (recipeText && parseRecipe(recipeText).recipe) {
    entries = (await listRecipeNodes(paths, recipeText, { limit: Number.MAX_SAFE_INTEGER })).entries;
    rules = (JSON.parse(recipeText) as { rules: { id: string }[] }).rules.map((r) => r.id).sort();
  }
  return {
    gaps,
    ended,
    recipeText,
    lockText,
    run: {
      score: scoreRecipe(labels, entries),
      rules,
      keys: nodeKeys(entries),
      workItems: items,
      modelCalls,
      tokens,
      attempts: modelCalls,
    },
    trace,
  };
}

function writeGenerated(out: string, name: string, recipe: string, lock: string | null): void {
  mkdirSync(resolve(out), { recursive: true });
  writeFileSync(join(resolve(out), `${name}.recipe.json`), recipe);
  if (lock) writeFileSync(join(resolve(out), `${name}.lock.json`), lock);
}

const labelsDir = join(repoRoot, "evals/recipes");

async function main(): Promise<number> {
  const scratch = mkdtempSync(join(tmpdir(), "codeplumb-recipe-gen-"));
  try {
    const args = parseArgs(process.argv.slice(2));
    const repos = readRepos();
    const roles = readRecipeRepos();
    const leaked = leakedNames(roles);
    const names = reposOfRole(roles, args.role)
      .filter((r) => existsSync(join(labelsDir, `${r.name}.labels.json`)))
      .map((r) => r.name);
    for (const n of args.only) if (!names.includes(n)) throw new InputError(`no labels for ${n}`);
    const life = args.lifecycle ? readJson(resolve(args.lifecycle), lifecycleSchema, "lifecycle file") : {};
    for (const n of Object.keys(life))
      if (!names.includes(n)) throw new InputError(`lifecycle names unknown repo ${n}`);
    const picked = names.filter((n) => args.only.length === 0 || args.only.includes(n));
    const rows: Record<string, Measured> = {};
    const unmeasured: Record<string, string> = {};
    const text: string[] = [];
    const lifeRuns: Record<string, LifecycleRun[]> = {};
    const handRuns: Record<string, HandRun[]> = {};
    const lifeFile: Lifecycle = {};
    for (const name of picked) {
      const repo = repos.find((r) => r.name === name);
      if (!repo)
        throw new InputError(`${name} is in evals/recipes/repos.json but not in evals/oss/repos.json`);
      if (roles.find((r) => r.name === name)?.sha !== repo.sha)
        throw new InputError(`${name}: evals/recipes/repos.json and evals/oss/repos.json pin different shas`);
      const labels = readJson(join(labelsDir, `${name}.labels.json`), labelsSchema, "labels file");
      if (labels.sha !== repo.sha)
        throw new InputError(`${name}: labels are for ${labels.sha}, repos.json pins ${repo.sha}`);
      const clone = targetDir(repo);
      if (!existsSync(clone)) {
        unmeasured[name] =
          `clone missing (${name}@${repo.sha.slice(0, 7)}); run pnpm eval:clone --only ${name}`;
        text.push(`${name}: unmeasured, ${unmeasured[name]}`);
        continue;
      }
      const head = execFileSync("git", ["-C", clone, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      if (head !== repo.sha) throw new InputError(`${clone} is at ${head}, not ${repo.sha}`);
      const work = mkdtempSync(join(scratch, "r-"));
      try {
        const copy = scratchCopy(clone, work);
        const r = await measureTemplates(copy, labels, join(work, "data"));
        rows[name] = r.measured;
        text.push(renderMeasured(name, r.measured, leaked.includes(name)));
        if (args.out && args.runLifecycle === 0 && r.recipe) writeGenerated(args.out, name, r.recipe, r.lock);
        for (let i = 0; i < args.runLifecycle; i++) {
          const w3 = mkdtempSync(join(scratch, "m-"));
          const h = await runLifecycleOnce(
            scratchCopy(clone, w3),
            labels,
            join(w3, "data"),
            {
              items: args.itemCap,
              tokens: args.tokenCap,
            },
            name,
            args.trace !== undefined,
          );
          handRuns[name] = [...(handRuns[name] ?? []), h];
          if (args.out && i === 0 && h.recipeText) writeGenerated(args.out, name, h.recipeText, h.lockText);
          if (args.out && h.recipeText) {
            const f = join(resolve(args.out), `${name}.run${i + 1}.recipe.json`);
            writeFileSync(f, h.recipeText);
            lifeFile[name] = {
              runs: [
                ...(lifeFile[name]?.runs ?? []),
                {
                  recipe: f,
                  workItems: h.run.workItems,
                  modelCalls: h.run.modelCalls,
                  tokens: h.run.tokens,
                  attempts: h.run.attempts,
                },
              ],
            };
          }
        }
        for (const h of handRuns[name] ?? []) lifeRuns[name] = [...(lifeRuns[name] ?? []), h.run];
        const runs = life[name]?.runs;
        if (runs) {
          lifeRuns[name] = [];
          for (const run of runs) {
            const w2 = mkdtempSync(join(scratch, "l-"));
            lifeRuns[name].push(await scoreRun(scratchCopy(clone, w2), labels, join(w2, "data"), run));
          }
        }
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    }
    text.push("", renderTotals(totals(rows, leaked)));
    text.push(
      "",
      `Full lifecycle (headless author and reviewer, recall, precision, cost, agreement): ${Object.keys(lifeRuns).length ? "" : NOT_MEASURED}`,
    );
    for (const [n, r] of Object.entries(lifeRuns)) text.push(renderLifecycle(n, r));
    const all = Object.values(lifeRuns).flat();
    if (all.length) {
      const c = costOf(all);
      text.push(
        `Cost in all: ${c.workItems} work items, ${c.tokens} tokens (caps ${CAPS.workItems}, ${CAPS.tokens}): ${c.withinCaps ? "within" : "OVER"}`,
      );
    }
    for (const n of picked)
      if (!lifeRuns[n] && !unmeasured[n]) text.push(`  ${n}: full lifecycle ${NOT_MEASURED}`);
    const report = `${text.join("\n")}\n`;
    process.stdout.write(report);
    if (args.report) writeFileSync(resolve(args.report), report);
    const traces = Object.entries(handRuns).flatMap(([n, hs]) =>
      hs.map((h, i) => ({ n, i, lines: h.trace })),
    );
    if (traces.length) {
      const t = ["", "Where each work item ended:"];
      for (const x of traces) t.push(`run ${x.i + 1} of ${renderTrace(x.n, x.lines)}`);
      process.stdout.write(`${t.join("\n")}\n`);
      if (args.report) appendFileSync(resolve(args.report), `${t.join("\n")}\n`);
    }
    if (args.trace) writeFileSync(resolve(args.trace), traceText(traces.flatMap((x) => x.lines)));
    const gapLines = Object.entries(handRuns).flatMap(([n, hs]) =>
      hs.map(
        (h, i) =>
          `  ${n} run ${i + 1}: ended on ${h.ended}; cannot_express gaps: ${h.gaps.length ? h.gaps.join(", ") : "none"}`,
      ),
    );
    if (gapLines.length) process.stdout.write(`${["Lifecycle runs:", ...gapLines].join("\n")}\n`);
    if (args.lifecycleOut)
      writeFileSync(resolve(args.lifecycleOut), `${JSON.stringify(lifeFile, null, 2)}\n`);
    if (args.json)
      writeFileSync(
        resolve(args.json),
        `${JSON.stringify({ template: rows, unmeasured, lifecycle: lifeRuns }, null, 2)}\n`,
      );
    return 0;
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`);
    return err instanceof InputError || err instanceof z.ZodError ? 2 : 1;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exitCode = await main();
