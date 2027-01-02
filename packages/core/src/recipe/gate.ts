import { createHash } from "node:crypto";
import type { z } from "zod";
import type { Adapter, AdapterNode } from "../adapters/framework.js";
import { recipeAdapter } from "../adapters/recipe.js";
import { BUILTIN_EXCLUDES, loadConfig, matchesAny } from "../config/index.js";
import { isTestPath } from "../dup/filters.js";
import type { CodePlumbPaths } from "../paths/index.js";
import type { EdgeRecord } from "../types.js";
import { checkRecipeText, type MatchSite, type RuleCheck } from "./check.js";
import type { RequestSite } from "./engine.js";
import { parseRecipe } from "./load.js";
import { withRecipeStore } from "./nodes.js";
import { isTextRule, ruleSchemaFor, ruleSignature } from "./schema.js";

/**
 * The deterministic recipe gate (spec section 5, "Recipe gate"). It runs on submit, at review time and in CI, and
 * never reads rule text or code into what it reports: a failure is a fixed gate name and a fixed fix text.
 */
export const GATE_NAMES = [
  "schema",
  "examples",
  "engine",
  "min_matches",
  "coverage",
  "scope",
  "yield",
  "unreadable",
  "conflict",
  "determinism",
] as const;
export type GateName = (typeof GATE_NAMES)[number];

/** One fixed text per gate. Never built from rule text or code. */
export const GATE_FIX: Record<GateName, string> = {
  schema:
    "Make the rule fit the rule schema: a new id, the fields of its language, and a short lowercase adapter label.",
  examples:
    "Give the rule at least 2 match and 2 noMatch examples (1 and 1 for a human or template rule) that all pass.",
  engine:
    "Change the rule so ast-grep accepts it and its regular expressions finish inside their time budget.",
  min_matches: "Widen the rule so it matches at least the required number of places in this repository.",
  coverage: "Add or widen rules until they cover at least 80% of the candidate sites.",
  scope: "Narrow the rule so most matches lie on the probe sites of its kind and none in an excluded file.",
  yield: "Fix the emit so at least half of the matches make a node or an edge.",
  unreadable: "Fix the captures so at most 20% of the emitted nodes carry an unreadable reason.",
  conflict:
    "Change the rule so it does not make a node that another approved rule already makes differently.",
  determinism: "Remove whatever makes two runs differ, so the same input gives the same nodes.",
};

/** A place in a file. `endLine` makes it a range. `kind` is the node kind hint (`endpoint`, `table`, ...). */
export interface GateSite {
  file: string;
  line: number;
  endLine?: number;
  kind?: string;
}

/** A node another approved rule already makes. */
export interface GateOtherNode {
  id: string;
  label: string;
  kind: string;
  file: string;
}

export interface GateOptions {
  /** Rules to gate; default every rule of the text. The rest of the recipe still runs. */
  ruleIds?: readonly string[];
  /** Who wrote the rules: a `human` rule needs fewer examples and is exempt from `min_matches`. */
  origin: "template" | "model" | "human";
  /** `coverage`: the sites a candidate found. Absent or empty: the gate passes. */
  candidateSites?: readonly GateSite[];
  /** `scope`: sites where a node of a kind is known to be. Absent: only the excluded-file half is checked. */
  probeSites?: readonly GateSite[];
  /** `conflict`: the nodes of the other approved rules. */
  otherNodes?: readonly GateOtherNode[];
  /**
   * `yield`: the rules of the text that are approved. A call is claimed by one rule, so a rule with an approved twin (the
   * same signature) is measured again without it.
   */
  approvedIds?: readonly string[];
  /** `schema`: ids that other rules already use (leave out the rule under update). */
  takenIds?: readonly string[];
  /** `min_matches`: the count a rule needs (a router, a table or a text rule needs 1 at most). */
  minMatches: number;
  /**
   * Filled with the readable request sites the gated rules make (file and line, from the run of the whole recipe): where
   * a kept template rule covers a call. An out parameter, so the report (printed, stored) never holds it.
   */
  requestSites?: { rule: string; file: string; line: number }[];
}

export interface GateRuleReport {
  id: string;
  passed: boolean;
  failed: GateName[];
  /**
   * Safe schema rejection details (field paths, expected types/allowed values, and fixed schema messages only).
   * Never echoes submitted values, unknown key names, or repository text.
   */
  schemaErrors?: string[];
  matches: number;
  /**
   * Of `matches`, the calls a `request` rule's `receiverDecl` check turned away (another object's `get`): they are no
   * match for the `yield` gate. Zero for a rule with no `receiverDecl`, and for one whose check was skipped (a regex
   * that timed out, did not compile or met the run's regex budget), which the gate reads as before.
   */
  rejected: number;
  /**
   * Of `matches`, those in test files. The index never reads a test file with a code rule, so the lock's evidence leaves
   * them out: drift compares it with what an index run counts.
   */
  inTests: number;
  /** Nodes and edges that exist only because of this rule. */
  emits: number;
  /** The nodes of `emits` per kind (`endpoint`, `table`, ...; reads and writes as `read` and `write`). */
  nodes: Record<string, number>;
  /** The share of the emitted nodes that carry `data.reason`, 0 to 1. */
  unreadable: number;
}

export interface GateReport {
  rules: GateRuleReport[];
  /** sha256 of the sorted node and edge list the whole recipe makes. */
  nodesHash: string;
}

/** What one run of the recipe makes, reduced to what the gate compares. */
export interface GateGraph {
  /** `rules`: the ids of the rules whose emits made the node or edge (a node two rules make lists both). */
  nodes: { id: string; kind: string; label: string; file: string; unreadable: boolean; rules: string[] }[];
  /** `at`: the `file:line` of every access the edge stands for (one function's reads of one table are one edge). */
  edges: { key: string; kind: "read" | "write"; rules: string[]; at?: string[] }[];
  /** The request sites of `request` rules; they are no nodes, so they are listed on their own. */
  requests?: RequestSite[];
  /** Per `request` rule, the matches its receiver check turned away (see `GateRuleReport.rejected`). */
  rejected?: Record<string, number>;
}

export interface GateDeps {
  /** The run of a recipe text; tests give a fake. */
  graph?: (paths: CodePlumbPaths, text: string) => Promise<GateGraph>;
}

const ADAPTER_LABEL = /^[a-z0-9][a-z0-9-]{0,39}$/;
const COVERAGE_MIN = 0.8;
const SCOPE_OUTSIDE_MAX = 0.5;
const YIELD_MIN = 0.5;
const UNREADABLE_MAX = 0.2;
const MAX_SCHEMA_ERRORS = 6;

const safePath = (path: readonly PropertyKey[]): string =>
  path.map((seg) => (typeof seg === "number" ? `[${seg}]` : String(seg))).join(".") || "rule";

/** Formats a Zod v4 error into safe, fixed strings naming only field paths and allowed types/values. */
export function formatSafeSchemaIssues(err: z.ZodError, max = MAX_SCHEMA_ERRORS): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (msg: string): void => {
    if (out.length >= max || seen.has(msg)) return;
    seen.add(msg);
    out.push(msg);
  };
  for (const issue of err.issues) {
    const at = safePath(issue.path);
    const raw = issue as unknown as Record<string, unknown>;
    switch (issue.code) {
      case "invalid_type": {
        const expected = typeof raw.expected === "string" ? raw.expected : "valid value";
        push(`${at}: expected ${expected}`);
        break;
      }
      case "invalid_value": {
        const values = Array.isArray(raw.values)
          ? raw.values.filter(
              (v): v is string | number | boolean =>
                typeof v === "string" || typeof v === "number" || typeof v === "boolean",
            )
          : [];
        if (values.length > 0) {
          push(`${at}: expected one of ${values.map(String).join(" | ")}`);
        } else {
          push(`${at}: invalid value`);
        }
        break;
      }
      case "unrecognized_keys": {
        push(`${at}: contains unrecognized key(s)`);
        break;
      }
      case "invalid_union": {
        const directOptions = Array.isArray(raw.options)
          ? raw.options.filter(
              (v): v is string | number | boolean =>
                typeof v === "string" || typeof v === "number" || typeof v === "boolean",
            )
          : [];
        if (directOptions.length > 0) {
          push(`${at}: expected one of ${directOptions.map(String).join(" | ")}`);
          break;
        }
        const branchValues = new Set<string>();
        const branchErrors = Array.isArray(raw.errors) ? raw.errors : [];
        for (const list of branchErrors) {
          if (!Array.isArray(list)) continue;
          for (const sub of list) {
            const s = sub as { code?: string; path?: PropertyKey[]; values?: unknown[] };
            if (
              s.code === "invalid_value" &&
              Array.isArray(s.values) &&
              s.path?.length === 1 &&
              s.path[0] === "kind"
            ) {
              for (const v of s.values) if (typeof v === "string") branchValues.add(v);
            }
          }
        }
        if (branchValues.size > 0) {
          push(`${at}.kind: expected one of ${[...branchValues].join(" | ")}`);
        } else {
          push(`${at}: does not match any allowed shape`);
        }
        break;
      }
      case "too_small": {
        const min = typeof raw.minimum === "number" ? raw.minimum : undefined;
        push(min !== undefined ? `${at}: must have at least ${min}` : `${at}: value is too small`);
        break;
      }
      case "too_big": {
        const mx = typeof raw.maximum === "number" ? raw.maximum : undefined;
        push(mx !== undefined ? `${at}: must have at most ${mx}` : `${at}: value is too large`);
        break;
      }
      case "invalid_format":
      case "custom": {
        // Hardcoded schema messages never interpolate submitted values; keep only safe ASCII text.
        const msg = issue.message.replace(/[^A-Za-z0-9 ._:,()[\]<>/$|@-]/g, "").slice(0, 120);
        push(`${at}: ${msg || "invalid format"}`);
        break;
      }
      default: {
        push(`${at}: invalid value`);
      }
    }
    if (out.length >= max) break;
  }
  return out;
}

/** The recipe adapter over the working tree, as the gate compares it. */
export function recipeGraph(paths: CodePlumbPaths, text: string): Promise<GateGraph> {
  // The store keeps one node per id, so what each rule made is read from the adapter's output before it is stored.
  const made: {
    nodes: AdapterNode[];
    edges: EdgeRecord[];
    requests: RequestSite[];
    rejected: Record<string, number>;
  } = { nodes: [], edges: [], requests: [], rejected: {} };
  const tap: Adapter<never> = {
    ...(recipeAdapter as Adapter<never>),
    link(ctx) {
      const out = (recipeAdapter as Adapter<never>).link?.(ctx) ?? {};
      made.nodes.push(...(out.nodes ?? []));
      made.edges.push(...(out.edges ?? []));
      made.requests.push(...(out.requestSites ?? []));
      for (const [id, n] of Object.entries(out.rejectedReceivers ?? {}))
        made.rejected[id] = (made.rejected[id] ?? 0) + n;
      return out;
    },
  };
  return withRecipeStore(
    paths,
    parseRecipe(text),
    (store) => {
      const pathOf = new Map(store.effectiveFiles().map((f) => [f.id, f.path]));
      const nodes = new Map<string, GateGraph["nodes"][number]>();
      for (const n of made.nodes) {
        const hit = nodes.get(n.id);
        if (hit) hit.rules = [...new Set([...hit.rules, ...(n.rules ?? [])])].sort();
        else
          nodes.set(n.id, {
            id: n.id,
            kind: n.kind,
            label: n.label,
            file: pathOf.get(n.fileId) ?? n.fileId,
            unreadable: typeof n.data.reason === "string",
            rules: [...(n.rules ?? [])].sort(),
          });
      }
      const edges = new Map<string, GateGraph["edges"][number]>();
      for (const e of made.edges) {
        if (e.kind !== "reads" && e.kind !== "writes") continue;
        const key = `${e.kind}|${e.src}|${e.dst}|${e.fileId}|${e.evidence.join(",")}`;
        const hit = edges.get(key);
        if (hit) hit.rules = [...new Set([...hit.rules, ...(e.rules ?? [])])].sort();
        else
          edges.set(key, {
            key,
            kind: e.kind === "reads" ? "read" : "write",
            rules: [...(e.rules ?? [])].sort(),
            at: e.evidence,
          });
      }
      return {
        nodes: [...nodes.values()],
        edges: [...edges.values()],
        requests: made.requests,
        rejected: made.rejected,
      };
    },
    tap,
  );
}

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

/** The hash of the sorted node and edge list. */
export function graphHash(g: GateGraph): string {
  const lines = [
    ...g.nodes.map((n) => `node|${n.id}|${n.kind}|${n.label}|${n.file}|${n.unreadable}`),
    ...g.edges.map((e) => `edge|${e.key}`),
    ...(g.requests ?? []).map(
      (q) =>
        `request|${q.rule}|${q.file}|${q.line}|${q.caller}|${q.methods.join(",")}|${JSON.stringify(q.paths)}|${q.baseDropped}|${q.unreadable ?? ""}`,
    ),
  ];
  return sha256(lines.sort().join("\n"));
}

type RawRule = Record<string, unknown>;
const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

const inSite = (s: MatchSite, site: GateSite): boolean =>
  s.file === site.file && s.line >= site.line && s.line <= (site.endLine ?? site.line);

const hintOf = (raw: RawRule): string | undefined => {
  const kind = asRecord(raw.emit)?.kind;
  return kind === "fileRoute" ? "route" : typeof kind === "string" ? kind : undefined;
};

/**
 * Fills the counts `report` takes from one run of the recipe (`emits`, `nodes`, `unreadable`, `rejected`) for rule `id`,
 * and says whether it passes `yield`. `sites` are the places the rule matched.
 */
function measure(
  report: GateRuleReport,
  graph: GateGraph,
  id: string,
  kind: unknown,
  sites: readonly MatchSite[],
  isText: boolean,
): boolean {
  const nodes = graph.nodes.filter((n) => n.rules.includes(id));
  const edges = graph.edges.filter((e) => e.rules.includes(id));
  report.emits = nodes.length + edges.length;
  report.nodes = {};
  for (const n of nodes) report.nodes[n.kind] = (report.nodes[n.kind] ?? 0) + 1;
  for (const e of edges) report.nodes[e.kind] = (report.nodes[e.kind] ?? 0) + 1;
  report.unreadable = nodes.length > 0 ? nodes.filter((n) => n.unreadable).length / nodes.length : 0;
  // A request site is no node: the yield is the share of matches with a readable path, and the unreadable share
  // is that of its sites with no readable path.
  const requests = (graph.requests ?? []).filter((q) => q.rule === id);
  if (requests.length > 0) {
    const readable = requests.filter((q) => q.unreadable === undefined).length;
    report.emits += readable;
    if (readable > 0) report.nodes.request = readable;
    report.unreadable = (requests.length - readable) / requests.length;
  }
  // A call the receiver check turned away is another object's, no match of this rule: it is in neither number. A
  // rule whose every match was turned away made nothing, and still fails.
  report.rejected = Math.min(graph.rejected?.[id] ?? 0, report.matches);
  // The index never reads test files with a recipe's code rules, so a match in one cannot make anything either.
  report.inTests = isText ? 0 : sites.filter((s) => isTestPath(s.file)).length;
  const counted = report.matches - report.rejected - report.inTests;
  // Several accesses of one table in one function are one edge, so the yield counts the matches the edges stand for.
  const at = new Set(edges.flatMap((e) => e.at ?? []));
  const recorded = sites.filter((s) => at.has(`${s.file}:${s.line}`)).length;
  const made = report.emits - edges.length + Math.max(edges.length, recorded);
  // A router is a fact the mount graph reads (`basePath` adds a prefix to one), not a node of its own.
  return kind === "router" || (report.emits > 0 && made >= counted * YIELD_MIN);
}

/**
 * Runs the ten gates over the rules of `recipeText` in the repository of `paths`. The whole recipe runs (a rule can
 * need another's routers), the report is for `ruleIds` (default all). `emits` counts what the run of the whole recipe
 * made through the rule: the nodes and edges that carry its id.
 */
export async function runGate(
  paths: CodePlumbPaths,
  recipeText: string,
  opts: GateOptions,
  deps: GateDeps = {},
): Promise<GateReport> {
  const graphOf = deps.graph ?? recipeGraph;
  let parsed: unknown;
  try {
    parsed = JSON.parse(recipeText);
  } catch {
    parsed = undefined;
  }
  const rawRules: unknown[] = Array.isArray(asRecord(parsed)?.rules)
    ? (asRecord(parsed)?.rules as unknown[])
    : [];
  const idOf = (r: unknown, i: number): string => {
    const id = asRecord(r)?.id;
    return typeof id === "string" ? id : `#${i + 1}`;
  };
  const ids = rawRules.map(idOf);
  const wanted = opts.ruleIds ?? ids;
  const loaded = parseRecipe(recipeText);
  const skipped = new Set(loaded.skipped ?? []);
  const taken = new Set(opts.takenIds ?? []);

  const sites = new Map<string, MatchSite[]>();
  const check = loaded.recipe ? checkRecipeText(paths, recipeText, sites) : { rules: [], errors: [] };
  const checkOf = new Map<string, RuleCheck>(check.rules.map((r) => [r.id, r]));

  // Gate `schema` first: a rule that fails it is not run any further.
  const schemaOk = new Map<string, boolean>();
  const schemaErrors = new Map<string, string[]>();
  for (const id of wanted) {
    const at = ids.indexOf(id);
    const raw = at >= 0 ? asRecord(rawRules[at]) : undefined;
    const errs: string[] = [];
    if (loaded.recipe === null) {
      errs.push("recipe: invalid JSON or recipe shell");
    } else if (raw === undefined) {
      errs.push("rule: expected object");
    } else {
      const parsedRule = ruleSchemaFor(raw).safeParse(raw);
      if (!parsedRule.success) {
        errs.push(...formatSafeSchemaIssues(parsedRule.error));
      }
    }
    if (ids.filter((x) => x === id).length !== 1) {
      errs.push("id: duplicate rule id in submission");
    }
    if (skipped.has(id)) {
      errs.push("rule: skipped by recipe loader");
    }
    if (taken.has(id)) {
      errs.push("id: already used by another rule");
    }
    if (errs.length === 0 && opts.origin === "model") {
      const adapter = asRecord(asRecord(raw?.emit)?.data)?.adapter;
      if (adapter !== undefined && (typeof adapter !== "string" || !ADAPTER_LABEL.test(adapter))) {
        errs.push("emit.data.adapter: must match lowercase kebab-case label (1-40 chars)");
      }
    }
    const ok = errs.length === 0;
    schemaOk.set(id, ok);
    if (!ok) schemaErrors.set(id, errs.slice(0, MAX_SCHEMA_ERRORS));
  }

  const base = loaded.recipe ? await graphOf(paths, recipeText) : { nodes: [], edges: [] };
  const nodesHash = graphHash(base);
  const second = loaded.recipe ? graphHash(await graphOf(paths, recipeText)) : nodesHash;
  const deterministic = second === nodesHash;

  const reports: GateRuleReport[] = [];
  const submitted: { id: string; raw: RawRule; sites: MatchSite[] }[] = [];
  const config = loadConfig(paths);
  const others = new Map((opts.otherNodes ?? []).map((n) => [n.id, n]));

  type Pending = { report: GateRuleReport; failed: Set<GateName> };
  const pending: Pending[] = [];

  /** The other rules of the text that take the same calls as `id` and count: approved, or gated before it and passed. */
  const approvedIds = new Set(opts.approvedIds ?? []);
  const twinsOf = (id: string, raw: RawRule): Set<string> => {
    const signature = ruleSignature(raw);
    const passed = new Set(pending.filter((p) => p.failed.size === 0).map((p) => p.report.id));
    return new Set(
      rawRules
        .map((r, i) => ({ r, other: idOf(r, i) }))
        .filter(
          ({ r, other }) =>
            other !== id && (approvedIds.has(other) || passed.has(other)) && ruleSignature(r) === signature,
        )
        .map(({ other }) => other),
    );
  };

  for (const id of wanted) {
    const failed = new Set<GateName>();
    const report: GateRuleReport = {
      id,
      passed: false,
      failed: [],
      matches: 0,
      rejected: 0,
      inTests: 0,
      emits: 0,
      nodes: {},
      unreadable: 0,
    };
    pending.push({ report, failed });
    reports.push(report);
    if (!schemaOk.get(id)) {
      failed.add("schema");
      const errs = schemaErrors.get(id);
      if (errs && errs.length > 0) report.schemaErrors = errs;
      continue;
    }
    const raw = asRecord(rawRules[ids.indexOf(id)]) as RawRule;
    const c = checkOf.get(id);
    const mine = sites.get(id) ?? [];
    report.matches = c?.matches ?? 0;
    submitted.push({ id, raw, sites: mine });

    // examples
    const human = opts.origin === "human";
    const need = opts.origin === "model" ? 2 : 1;
    const ex = asRecord(raw.examples);
    const nMatch = Array.isArray(ex?.match) ? ex.match.length : 0;
    const nNo = Array.isArray(ex?.noMatch) ? ex.noMatch.length : 0;
    if (nMatch < need || nNo < need || (c?.examples.failed.length ?? 0) > 0) failed.add("examples");

    // engine
    const engineOk = c?.valid === true;
    if (!engineOk) failed.add("engine");

    // min_matches
    const text = isTextRule(raw as never);
    const kind = asRecord(raw.emit)?.kind;
    const lenient = text || kind === "router" || kind === "table";
    const minimum = lenient ? Math.min(opts.minMatches, 1) : opts.minMatches;
    if (!human && report.matches < minimum) failed.add("min_matches");

    // scope
    const probes = opts.probeSites;
    // No probe looks for requests, so a request rule has no probe sites to lie outside of.
    if (probes && kind !== "request") {
      const hint = hintOf(raw);
      const mineProbes = probes.filter((p) => p.kind === hint);
      const outside = mine.filter((s) => !mineProbes.some((p) => inSite(s, p))).length;
      if (mine.length > 0 && outside > mine.length * SCOPE_OUTSIDE_MAX) failed.add("scope");
    }
    if (mine.some((s) => matchesAny(BUILTIN_EXCLUDES, s.file) || matchesAny(config.exclude, s.file))) {
      failed.add("scope");
    }

    // yield, unreadable, conflict: from the nodes and edges that carry the rule's id
    if (engineOk && report.matches > 0 && loaded.recipe) {
      let yieldOk = measure(report, base, id, kind, mine, text);
      // A call is claimed by one rule: before a rule fails for what an identical one took, run the recipe without it.
      const twins = yieldOk ? new Set<string>() : twinsOf(id, raw);
      if (twins.size > 0) {
        const rules = rawRules.filter((r, i) => !twins.has(idOf(r, i)));
        const alone = await graphOf(paths, JSON.stringify({ ...asRecord(parsed), rules }));
        yieldOk = measure(report, alone, id, kind, mine, text);
      }
      if (!yieldOk) failed.add("yield");
      if (report.unreadable > UNREADABLE_MAX) failed.add("unreadable");
      for (const n of base.nodes.filter((x) => x.rules.includes(id))) {
        const other = others.get(n.id);
        if (other && (other.label !== n.label || other.kind !== n.kind || other.file !== n.file)) {
          failed.add("conflict");
        }
      }
    }
    if (!deterministic) failed.add("determinism");
  }

  // coverage: the submitted rules together against the candidate's sites
  const candidates = opts.candidateSites ?? [];
  if (candidates.length > 0 && submitted.length > 0) {
    const covered = candidates.filter((c) => submitted.some((r) => r.sites.some((s) => inSite(s, c)))).length;
    if (covered < candidates.length * COVERAGE_MIN) {
      for (const p of pending) if (schemaOk.get(p.report.id)) p.failed.add("coverage");
    }
  }

  for (const p of pending) {
    p.report.failed = GATE_NAMES.filter((g) => p.failed.has(g));
    p.report.passed = p.report.failed.length === 0;
  }
  if (opts.requestSites) {
    const reported = new Set(reports.map((r) => r.id));
    for (const q of base.requests ?? [])
      if (reported.has(q.rule) && q.unreadable === undefined)
        opts.requestSites.push({ rule: q.rule, file: q.file, line: q.line });
  }
  return { rules: reports, nodesHash };
}
