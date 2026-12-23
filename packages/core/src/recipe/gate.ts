import { createHash } from "node:crypto";
import type { Adapter, AdapterOutput } from "../adapters/framework.js";
import { recipeAdapter } from "../adapters/recipe.js";
import { BUILTIN_EXCLUDES, loadConfig, matchesAny } from "../config/index.js";
import type { CodePlumbPaths } from "../paths/index.js";
import { checkRecipeText, type MatchSite, type RuleCheck } from "./check.js";
import { HTTP_METHODS } from "./common-routes.js";
import { parseRecipe } from "./load.js";
import { withRecipeStore } from "./nodes.js";
import { isCommonRule, isTextRule, ruleSchemaFor } from "./schema.js";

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
  scope:
    "Narrow the rule so most matches lie on the probe sites of its kind and none in an excluded file. A message rule must not read HTTP routes (an HTTP method as its type or as the name of the call): emit those as endpoint.",
  yield:
    "Fix the emit so at least half of the matches make a node or an edge that no other rule makes. If other rules already cover the code, leave the rule out or skip the item.",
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
  /** `schema`: ids that other rules already use (leave out the rule under update). */
  takenIds?: readonly string[];
  /** `min_matches`: the count a rule needs (a router, a table or a text rule needs 1 at most). */
  minMatches: number;
}

export interface GateRuleReport {
  id: string;
  passed: boolean;
  failed: GateName[];
  matches: number;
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
  edges: { key: string; kind: "read" | "write"; rules: string[] }[];
  /** `AdapterOutput.routersUsed`. */
  routersUsed?: Record<string, number>;
  /** `AdapterOutput.httpNamed`. */
  httpNamed?: Record<string, string[]>;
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

/** The recipe adapter over the working tree, as the gate compares it. */
export function recipeGraph(paths: CodePlumbPaths, text: string): Promise<GateGraph> {
  // The store keeps one node per id, so what each rule made is read from the adapter's output before it is stored.
  const made: Required<Pick<AdapterOutput, "nodes" | "edges" | "routersUsed" | "httpNamed">> = {
    nodes: [],
    edges: [],
    routersUsed: {},
    httpNamed: {},
  };
  const tap: Adapter<never> = {
    ...(recipeAdapter as Adapter<never>),
    link(ctx) {
      const out = (recipeAdapter as Adapter<never>).link?.(ctx) ?? {};
      made.nodes.push(...(out.nodes ?? []));
      made.edges.push(...(out.edges ?? []));
      Object.assign(made.routersUsed, out.routersUsed);
      Object.assign(made.httpNamed, out.httpNamed);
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
          });
      }
      const { routersUsed, httpNamed } = made;
      return { nodes: [...nodes.values()], edges: [...edges.values()], routersUsed, httpNamed };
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
  for (const id of wanted) {
    const at = ids.indexOf(id);
    const raw = at >= 0 ? asRecord(rawRules[at]) : undefined;
    let ok = loaded.recipe !== null && raw !== undefined && ruleSchemaFor(raw).safeParse(raw).success;
    ok &&= ids.filter((x) => x === id).length === 1 && !skipped.has(id) && !taken.has(id);
    if (ok && opts.origin === "model") {
      const adapter = asRecord(asRecord(raw?.emit)?.data)?.adapter;
      if (adapter !== undefined && (typeof adapter !== "string" || !ADAPTER_LABEL.test(adapter))) ok = false;
    }
    schemaOk.set(id, ok);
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

  for (const id of wanted) {
    const failed = new Set<GateName>();
    const report: GateRuleReport = {
      id,
      passed: false,
      failed: [],
      matches: 0,
      emits: 0,
      nodes: {},
      unreadable: 0,
    };
    pending.push({ report, failed });
    reports.push(report);
    if (!schemaOk.get(id)) {
      failed.add("schema");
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
    const lenient = text || kind === "router" || kind === "table" || kind === "scope";
    const minimum = lenient ? Math.min(opts.minMatches, 1) : opts.minMatches;
    if (!human && report.matches < minimum) failed.add("min_matches");

    // scope
    const probes = opts.probeSites;
    // A prefix, a router or a mount of a common rule is not a site a probe finds; what it adds to is.
    const structural = isCommonRule(raw as never) && ["scope", "router", "mount"].includes(String(kind));
    const hint = hintOf(raw);
    const mineProbes = probes?.filter((p) => p.kind === hint) ?? [];
    // Not every language has a probe for message handlers: with no site to compare with, only the excluded files count.
    const unprobed = hint === "message" && mineProbes.length === 0;
    if (probes && !structural && !unprobed) {
      const outside = mine.filter((s) => !mineProbes.some((p) => inSite(s, p))).length;
      if (mine.length > 0 && outside > mine.length * SCOPE_OUTSIDE_MAX) failed.add("scope");
    }
    if (mine.some((s) => matchesAny(BUILTIN_EXCLUDES, s.file) || matchesAny(config.exclude, s.file))) {
      failed.add("scope");
    }

    // yield, unreadable, conflict: from the nodes and edges that carry the rule's id
    if (engineOk && report.matches > 0 && loaded.recipe) {
      const nodes = base.nodes.filter((n) => n.rules.includes(id));
      const edges = base.edges.filter((e) => e.rules.includes(id));
      report.emits = nodes.length + edges.length;
      for (const n of nodes) report.nodes[n.kind] = (report.nodes[n.kind] ?? 0) + 1;
      for (const e of edges) report.nodes[e.kind] = (report.nodes[e.kind] ?? 0) + 1;
      report.unreadable = nodes.length > 0 ? nodes.filter((n) => n.unreadable).length / nodes.length : 0;
      // A router is a fact the mount graph reads (`basePath` adds a prefix to one), not a node of its own. A `scope`
      // or a `mount` has none either, and counts the nodes whose path it is part of.
      if (kind !== "router" && report.emits < report.matches * YIELD_MIN) failed.add("yield");
      if (report.unreadable > UNREADABLE_MAX) failed.add("unreadable");
      // A router of a new language has no probe site of its own, so what shows that it is one is that it is used.
      if (kind === "router" && !human && isCommonRule(raw as never) && base.routersUsed) {
        const used = base.routersUsed[id] ?? 0;
        if (used === 0 || used * 2 < report.matches) failed.add("yield");
      }
      // A drafted `message` rule must not pass as a second way to read HTTP routes: client matching skips messages.
      if (kind === "message" && opts.origin === "model") {
        const http = probes?.filter((p) => p.kind === "endpoint") ?? [];
        const verbs = new Set(base.httpNamed?.[id]);
        const asRoute = mine.filter(
          (s) => verbs.has(`${s.file}\0${s.line}`) && http.some((p) => inSite(s, p)),
        );
        const type = asRecord(raw.emit)?.type;
        const literalType = typeof type === "string" && type.startsWith("=") ? type.slice(1) : "";
        const verbType = HTTP_METHODS.has(literalType.replace(/^:+/, "").toUpperCase());
        if (verbType || asRoute.length * 2 > mine.length) failed.add("scope");
      }
      for (const n of nodes) {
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
  return { rules: reports, nodesHash };
}
