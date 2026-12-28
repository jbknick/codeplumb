import { createHash } from "node:crypto";
import { loadConfig } from "../config/index.js";
import { pathOfFileId } from "../ids.js";
import { validateOverviewText } from "../overview/index.js";
import type { CodePlumbPaths } from "../paths/index.js";
import type { Store } from "../store/index.js";
import { checkRecipeText, type MatchSite } from "./check.js";
import { probeSites } from "./draft.js";
import { type GateDeps, type GateSite, recipeGraph, runGate } from "./gate.js";
import { loadRecipe } from "./load.js";
import {
  getRecipeWork,
  parseReasons,
  parseRuleTarget,
  type RecipeWorkItem,
  readLines,
  type SheetSite,
  sheetSnippet,
} from "./work.js";

/**
 * The host-side review decision (spec section 5, "Recipe review"): a deterministic sample of real matches for the
 * reviewer, a pure decision over the verdicts, and the revise loop. The model submits verdicts; the host sets the state.
 */
export const REVIEW_MAX_WRONG = 0;
export const REVIEW_MAX_UNSURE = 1;
export const REVIEW_MAX_MISSED = 1;
export const REVIEW_MAX_REVISIONS = 2;
export const SAMPLE_MATCHED = 10;
export const SAMPLE_UNMATCHED = 5;
export const SAMPLE_OUTSIDE = 3;
export const SAMPLE_PER_FILE = 2;
export const NOTE_MAX = 200;

export const REVIEW_DECISIONS = ["approve", "revise", "reject"] as const;
export type ReviewDecision = (typeof REVIEW_DECISIONS)[number];
export const REVIEW_REASONS = [
  "false_positive",
  "missed_sites",
  "wrong_kind",
  "wrong_path",
  "wrong_table",
  "wrong_handler",
  "too_broad",
  "none",
] as const;
export type ReviewReason = (typeof REVIEW_REASONS)[number];

export type SiteGroup = "matched" | "unmatched" | "outside";
const HIT_VERDICTS = ["correct", "wrong", "unsure"];
const MISS_VERDICTS = ["should_match", "correctly_unmatched", "unsure"];

export interface SampleSite {
  file: string;
  line: number;
}
export interface ReviewSampleSet<T extends SampleSite> {
  matched: T[];
  unmatched: T[];
  outside: T[];
}

export const siteId = (s: SampleSite): string => `${s.file}:${s.line}`;
const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

function pick<T extends SampleSite>(ruleHash: string, sites: readonly T[], max: number): T[] {
  const ordered = sites
    .map((s) => ({ s, key: sha256(`${ruleHash}\0${siteId(s)}`) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : siteId(a.s) < siteId(b.s) ? -1 : 1));
  const perFile = new Map<string, number>();
  const out: T[] = [];
  for (const { s } of ordered) {
    if (out.length >= max) break;
    const n = perFile.get(s.file) ?? 0;
    if (n >= SAMPLE_PER_FILE) continue;
    perFile.set(s.file, n + 1);
    out.push(s);
  }
  return out;
}

/**
 * The deterministic sample: sites ordered by `sha256(ruleHash, site id)`, at most 2 per file; up to 10 matched sites,
 * 5 candidate sites the rule did not match and 3 matches outside the candidate. The same input gives the same sample.
 */
export function reviewSample<T extends SampleSite>(
  ruleHash: string,
  matched: readonly T[],
  unmatched: readonly T[],
  outside: readonly T[],
): ReviewSampleSet<T> {
  return {
    matched: pick(ruleHash, matched, SAMPLE_MATCHED),
    unmatched: pick(ruleHash, unmatched, SAMPLE_UNMATCHED),
    outside: pick(ruleHash, outside, SAMPLE_OUTSIDE),
  };
}

export interface ReviewVerdict {
  site: string;
  verdict: string;
}
export interface ReviewInput {
  decision: ReviewDecision;
  reason: ReviewReason;
  verdicts: ReviewVerdict[];
  note?: string;
}

export type ReviewOutcome =
  | { state: "approved" }
  | { state: "draft"; reasons: ReviewReason[] }
  | { state: "rejected" }
  | { state: "proposed"; why: "gate_failed" };

export interface DecideArgs {
  decision: ReviewDecision;
  reason: ReviewReason;
  /** Verdict counts over the sample (a missing verdict counts as `unsure`). */
  wrong: number;
  unsure: number;
  missed: number;
  gatePassed: boolean;
  /** How often the rule was sent back to `draft` already. */
  revisions: number;
}

/** The pure decision. The reviewer's `decision` is a request: only the counts and the gate decide. */
export function decideReview(a: DecideArgs): ReviewOutcome {
  const thresholdsOk =
    a.wrong <= REVIEW_MAX_WRONG && a.unsure <= REVIEW_MAX_UNSURE && a.missed <= REVIEW_MAX_MISSED;
  if (a.decision === "reject") return { state: "rejected" };
  if (a.decision === "approve" && thresholdsOk) {
    return a.gatePassed ? { state: "approved" } : { state: "proposed", why: "gate_failed" };
  }
  if (a.revisions >= REVIEW_MAX_REVISIONS) return { state: "rejected" };
  const codes = new Set<ReviewReason>();
  if (a.reason !== "none") codes.add(a.reason);
  if (a.wrong > REVIEW_MAX_WRONG) codes.add("false_positive");
  if (a.missed > REVIEW_MAX_MISSED) codes.add("missed_sites");
  const reasons = REVIEW_REASONS.filter((r) => codes.has(r));
  return { state: "draft", reasons: reasons.length > 0 ? reasons : ["none"] };
}

interface RuleRow {
  rule_id: string;
  revision: number;
  rule_hash: string;
  body: string;
  shell: string | null;
  state: string;
  origin: "template" | "model" | "human";
  candidate: string | null;
  drafted_by: string | null;
}

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

function ruleOf(store: Store, item: Pick<RecipeWorkItem, "repo" | "target">): RuleRow | undefined {
  const rule = parseRuleTarget(item.target);
  if (!rule) return undefined;
  return store.db
    .prepare(
      `SELECT rule_id, revision, rule_hash, body, shell, state, origin, candidate, drafted_by
       FROM recipe_rules WHERE repo = ? AND rule_id = ? AND revision = ?`,
    )
    .get(item.repo, rule.ruleId, rule.revision) as RuleRow | undefined;
}

interface RuleRun {
  text: string;
  candidate: GateSite[];
  all: GateSite[];
  taken: string[];
  matches: MatchSite[];
}

/**
 * The other rules `init` proposed from the same template. It gated them together (a verb rule emits nothing without the
 * router rule), so review runs them together too, whatever their state is now: rejecting one does not fail the rest.
 */
function templateSiblings(store: Store, row: RuleRow): unknown[] {
  if (row.origin !== "template") return [];
  const rows = store.db
    .prepare(
      `SELECT body FROM recipe_rules WHERE repo = ? AND origin = 'template' AND drafted_by = ? AND rule_id <> ?
       ORDER BY rowid`,
    )
    .all(store.repo(), row.drafted_by, row.rule_id) as { body: string }[];
  return rows.flatMap((r) => {
    try {
      return [JSON.parse(r.body) as unknown];
    } catch {
      return [];
    }
  });
}

/** The recipe text with the stored rule in it, the candidate's sites and where the rule matches on the current tree. */
function runRule(store: Store, paths: CodePlumbPaths, row: RuleRow): RuleRun {
  const existing = loadRecipe(paths.root, { layer: "working" }, { requireApproval: false }).recipe;
  let shell: Record<string, unknown> = { version: 1, helpers: [] };
  try {
    shell = { ...shell, ...(asRecord(JSON.parse(row.shell || "{}")) ?? {}) };
  } catch {
    // keep the default shell
  }
  const keep = (existing?.rules ?? []).filter((r) => r.id !== row.rule_id);
  let body: unknown = null;
  try {
    body = JSON.parse(row.body);
  } catch {
    // an unreadable body makes a recipe the gate rejects at `schema`
  }
  const kept = new Set<unknown>(keep.map((r) => r.id));
  const siblings = templateSiblings(store, row).filter((r) => !kept.has(asRecord(r)?.id));
  const text = JSON.stringify({ ...shell, rules: [...keep, ...siblings, body] });
  const stored = store.db
    .prepare(
      "SELECT rule_id FROM recipe_rules WHERE repo = ? AND state IN ('proposed','approved') AND rule_id <> ?",
    )
    .all(store.repo(), row.rule_id) as { rule_id: string }[];
  const taken = [...new Set([...keep.map((r) => r.id), ...stored.map((s) => s.rule_id)])];
  const shape = row.candidate?.startsWith("shape:") ? row.candidate.slice("shape:".length) : undefined;
  const sites = probeSites(store, shape);
  const found = new Map<string, MatchSite[]>();
  checkRecipeText(paths, text, found);
  return { text, candidate: sites.candidate, all: sites.all, taken, matches: found.get(row.rule_id) ?? [] };
}

const inSite = (s: MatchSite, site: GateSite): boolean =>
  s.file === site.file && s.line >= site.line && s.line <= (site.endLine ?? site.line);

/** The three site lists a rule's sample is picked from. */
function splitSites(run: RuleRun): { matched: GateSite[]; unmatched: GateSite[]; outside: GateSite[] } {
  const seen = new Set<string>();
  const matches: GateSite[] = [];
  for (const m of run.matches) {
    if (seen.has(siteId(m))) continue;
    seen.add(siteId(m));
    matches.push({ file: m.file, line: m.line });
  }
  if (run.candidate.length === 0) return { matched: matches, unmatched: [], outside: [] };
  const matched = matches.filter((m) => run.candidate.some((c) => inSite(m, c)));
  const outside = matches.filter((m) => !run.candidate.some((c) => inSite(m, c)));
  const unmatched = run.candidate.filter((c) => !run.matches.some((m) => inSite(m, c)));
  return { matched, unmatched, outside };
}

interface Sampled {
  group: SiteGroup;
  site: GateSite;
}

function sampleOf(run: RuleRun, ruleHash: string): Sampled[] {
  const s = splitSites(run);
  const picked = reviewSample(ruleHash, s.matched, s.unmatched, s.outside);
  return [
    ...picked.matched.map((site) => ({ group: "matched" as const, site })),
    ...picked.unmatched.map((site) => ({ group: "unmatched" as const, site })),
    ...picked.outside.map((site) => ({ group: "outside" as const, site })),
  ];
}

/**
 * The sample for a claimed `review` item, as sheet sites (`id`, `group`, `untrusted_snippet`, and the node the rule
 * made in that file as `untrusted_emitted`). Pass it to `buildWorkSheet` as `sample`.
 */
export async function buildReviewSample(
  store: Store,
  paths: CodePlumbPaths,
  item: RecipeWorkItem,
  deps: GateDeps = {},
): Promise<SheetSite[]> {
  const row = ruleOf(store, item);
  if (!row) return [];
  const run = runRule(store, paths, row);
  const sample = sampleOf(run, row.rule_hash);
  const graph = await (deps.graph ?? recipeGraph)(paths, run.text);
  const cache = new Map<string, string[] | undefined>();
  return sample.map(({ group, site }) => {
    const lines = readLines(paths.root, site.file, cache);
    const to = group === "unmatched" ? (site.endLine ?? site.line) : site.line + 3;
    const text = lines ? lines.slice(site.line - 1, to).join("\n") : "";
    const emitted =
      group === "unmatched"
        ? undefined
        : graph.nodes
            .filter((n) => n.rules.includes(row.rule_id) && n.file === site.file)
            .map((n) => `${n.kind} ${n.label}`)
            .join("; ");
    return {
      path: site.file,
      line: site.line,
      untrusted_snippet: sheetSnippet(text),
      id: siteId(site),
      group,
      ...(emitted ? { untrusted_emitted: emitted } : {}),
    };
  });
}

export interface ReviewOptions {
  /** The reviewer; it must hold the claim and must not be the worker that drafted the rule. */
  workerId: string;
  /** The gate's `minMatches` (default 2). */
  minMatches?: number;
  /** False when one context did both the draft and this review (recorded as `review.independent`; default true). */
  independent?: boolean;
}

/** `revise` of a template rule: no author redrafts it, so it stays `proposed` for a person to decide. */
export type TemplateRevise = { state: "proposed"; why: "revise"; reasons: ReviewReason[] };

export type ReviewResult =
  | ((ReviewOutcome | TemplateRevise) & { rule_id: string })
  | { error: "unknown_item" | "not_review" | "not_claimed" | "own_draft" | "schema" };

const NOTE_OK = (raw: unknown): string | undefined => {
  if (raw === undefined) return undefined;
  const v = validateOverviewText(raw);
  return v.ok && v.text.length <= NOTE_MAX ? v.text : undefined;
};

/** Checks the shape of the input against the sample; returns the counts or undefined for a schema error. */
function tally(input: ReviewInput, sample: Sampled[]) {
  if (!REVIEW_DECISIONS.includes(input.decision)) return undefined;
  if (!REVIEW_REASONS.includes(input.reason)) return undefined;
  if (!Array.isArray(input.verdicts)) return undefined;
  const groupOf = new Map(sample.map((s) => [siteId(s.site), s.group]));
  const given = new Map<string, string>();
  for (const v of input.verdicts) {
    const rec = asRecord(v);
    if (!rec || typeof rec.site !== "string" || typeof rec.verdict !== "string") return undefined;
    const group = groupOf.get(rec.site);
    if (!group || given.has(rec.site)) return undefined;
    if (!(group === "unmatched" ? MISS_VERDICTS : HIT_VERDICTS).includes(rec.verdict)) return undefined;
    given.set(rec.site, rec.verdict);
  }
  let wrong = 0;
  let unsure = 0;
  let missed = 0;
  let correct = 0;
  for (const [id] of groupOf) {
    const v = given.get(id) ?? "unsure";
    if (v === "wrong") wrong++;
    else if (v === "unsure") unsure++;
    else if (v === "should_match") missed++;
    else correct++;
  }
  return { wrong, unsure, missed, sampled: groupOf.size, correct };
}

/**
 * Applies a reviewer's verdicts: re-runs the gate on the current tree, then sets `approved`, sends the rule back to
 * `draft` (the revision is closed as `rejected` and the draft item is reopened with the reason codes; at most 2
 * times) or sets `rejected`. A verdict for a site outside the sample is a schema error.
 */
export async function submitReview(
  store: Store,
  paths: CodePlumbPaths,
  workId: string,
  input: ReviewInput,
  opts: ReviewOptions,
  deps: GateDeps = {},
): Promise<ReviewResult> {
  const item = getRecipeWork(store, workId);
  if (!item) return { error: "unknown_item" };
  if (item.task !== "review") return { error: "not_review" };
  if (item.status !== "claimed" || item.claimedBy !== opts.workerId) return { error: "not_claimed" };
  const row = ruleOf(store, item);
  if (!row) return { error: "unknown_item" };
  const draftedBy = parseReasons(JSON.stringify(item.reasons)).drafted_by ?? row.drafted_by;
  if (draftedBy === opts.workerId) return { error: "own_draft" };

  const run = runRule(store, paths, row);
  const counts = tally(input, sampleOf(run, row.rule_hash));
  if (!counts) return { error: "schema" };

  const repo = store.repo();
  const revisions = Number(
    (
      store.db
        .prepare(
          `SELECT COUNT(*) AS n FROM recipe_rules WHERE repo = ? AND ${row.candidate ? "candidate" : "rule_id"} = ?
           AND json_extract(CASE WHEN json_valid(review) THEN review END, '$.outcome') = 'draft'`,
        )
        .get(repo, row.candidate ?? row.rule_id) as { n: number }
    ).n,
  );
  const wantsApproval = input.decision === "approve" && counts.wrong <= REVIEW_MAX_WRONG;
  let gatePassed = true;
  if (wantsApproval && counts.unsure <= REVIEW_MAX_UNSURE && counts.missed <= REVIEW_MAX_MISSED) {
    const report = await runGate(
      paths,
      run.text,
      {
        ruleIds: [row.rule_id],
        origin: row.origin,
        candidateSites: run.candidate,
        // `init` gates a template rule without the probe sites: a router or mount call need not be one.
        probeSites: row.origin === "template" ? undefined : run.all,
        takenIds: run.taken,
        otherNodes: store.mainAdapterNodes().map((n) => ({
          id: n.id,
          label: n.label,
          kind: n.kind,
          file: pathOfFileId(n.fileId),
        })),
        // A template rule was proposed with one match as enough (`proposeFromTemplates`); review asks no more of it.
        minMatches:
          row.origin === "template"
            ? Math.min(1, opts.minMatches ?? loadConfig(paths).recipes.minMatches)
            : (opts.minMatches ?? 2),
      },
      deps,
    );
    gatePassed = report.rules.find((r) => r.id === row.rule_id)?.passed === true;
  }
  const decided = decideReview({
    decision: input.decision,
    reason: input.reason,
    wrong: counts.wrong,
    unsure: counts.unsure,
    missed: counts.missed,
    gatePassed,
    revisions,
  });
  // A template rule has no draft item to reopen. Closing its revision as `rejected` would lose it.
  const outcome: ReviewOutcome | TemplateRevise =
    decided.state === "draft" && row.origin === "template"
      ? { state: "proposed", why: "revise", reasons: decided.reasons }
      : decided;
  // What an approval went over, so that a person is not told the reviewer asked for a revision.
  const over =
    input.decision === "approve" && "reasons" in outcome
      ? [
          ...(counts.wrong > REVIEW_MAX_WRONG ? ["wrong"] : []),
          ...(counts.unsure > REVIEW_MAX_UNSURE ? ["unsure"] : []),
          ...(counts.missed > REVIEW_MAX_MISSED ? ["missed"] : []),
        ]
      : [];
  const note = NOTE_OK(input.note);
  const review = JSON.stringify({
    outcome: outcome.state,
    decision: input.decision,
    reason: input.reason,
    independent: opts.independent ?? true,
    ...counts,
    ...("reasons" in outcome ? { reasons: outcome.reasons } : {}),
    ...(over.length > 0 ? { over } : {}),
    ...(outcome.state === "proposed" ? { why: outcome.why } : {}),
  });

  store.tx(() => {
    const state =
      outcome.state === "approved" ? "approved" : outcome.state === "proposed" ? "proposed" : "rejected";
    store.db
      .prepare(
        `UPDATE recipe_rules SET state = ?, review = ?, untrusted_note = ?, reviewed_by = ?
         WHERE repo = ? AND rule_id = ? AND revision = ?`,
      )
      .run(state, review, note ?? null, opts.workerId, repo, row.rule_id, row.revision);
    store.db
      .prepare("UPDATE recipe_work SET status = 'done', claimed_by = NULL, last_error = ? WHERE id = ?")
      .run(outcome.state === "proposed" ? outcome.why : null, workId);
    if (outcome.state === "draft" && row.candidate) {
      const draft = store.db
        .prepare(
          "SELECT id, reasons FROM recipe_work WHERE repo = ? AND target = ? AND task IN ('draft','update')",
        )
        .get(repo, row.candidate) as { id: string; reasons: string | null } | undefined;
      if (draft) {
        const reasons = { ...parseReasons(draft.reasons), revise: outcome.reasons, revise_rule: row.rule_id };
        store.db
          .prepare(
            `UPDATE recipe_work SET status = 'pending', claimed_by = NULL, claimed_at = NULL, attempts = 0,
             last_error = NULL, reasons = ? WHERE id = ?`,
          )
          .run(JSON.stringify(reasons), draft.id);
      }
    }
  });
  return { ...outcome, rule_id: row.rule_id };
}
