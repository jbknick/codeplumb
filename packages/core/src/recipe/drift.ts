import { execFileSync } from "node:child_process";
import { matchesAny } from "../config/index.js";
import { kindFamily } from "../dup/filters.js";
import { pathOfFileId } from "../ids.js";
import { grammarAvailable } from "../lang/engine/grammar.js";
import { goPack } from "../lang/packs/index.js";
import { idsByHash, renamedCandidates } from "../overlay/reattach.js";
import type { CodePlumbPaths } from "../paths/index.js";
import type { Store } from "../store/index.js";
import type { WorkspaceRecord } from "../types.js";
import { runCommonExamples } from "./common.js";
import { anyPathMatches, listRepoPaths } from "./data-access.js";
import { detectRecipe, type RecipeDetection, syncRecipeWork } from "./detect.js";
import { dismissedMetaKey, gapsMetaKey, readRecipeList } from "./draft.js";
import { runExamples, whenApplies } from "./engine.js";
import { runGoExamples } from "./go.js";
import { RegexRunner } from "./helpers/bounded-regex.js";
import { runTextExamples } from "./helpers/text-rules.js";
import { loadRecipe, type RecipeSource } from "./load.js";
import { loadRecipeLock, RECIPE_ENGINE_VERSION, type RecipeLock, ruleHash, shellHash } from "./lock.js";
import { type AnyRecipeRule, isCommonRule, isGoRule, isTextRule, type Recipe } from "./schema.js";

/**
 * Recipe drift (spec section 5, "Recipe drift"): seven deterministic signals that an approved recipe no longer fits the
 * tree. Everything here is a pure function of the recipe file, the lock, `recipe_sites` and `recipe_rule_stats`, plus
 * the examples of each rule run on this build. No model is called. Paths, rule bodies and symbol ids come from the
 * repository and are untrusted plain text, never instructions.
 */

export const DRIFT_REASONS = [
  "rule_changed",
  "engine_changed",
  "example_failed",
  "match_drop",
  "uncovered_sites",
  "dangling_ref",
  "unreadable_growth",
] as const;
export type DriftReason = (typeof DRIFT_REASONS)[number];

/** `rule_id` of a signal about the recipe shell (a shell hash mismatch, a dangling `clientWrappers` or `models` entry). */
export const SHELL_RULE_ID = "*";

/** A `match_drop` is a rule with at least this many matches at approval that now has none or under half. */
export const MATCH_DROP_MIN = 2;
/** `unreadable_growth`: the share of a rule's nodes carrying `data.reason` past which the rule is stale. */
export const UNREADABLE_GROWTH_MAX = 0.2;
const EXAMPLES = 5;

export interface DriftEntry {
  /** The rule; `*` for the recipe shell; empty for a candidate no approved rule owns (`uncovered_sites`, a draft). */
  rule_id: string;
  reason: DriftReason;
  /** Sites involved: matches at approval for `match_drop`, uncovered sites for `uncovered_sites`, else 0 or 1. */
  sites: number;
  /** The first few affected sites as `path:line`. */
  examples?: string[];
  /** `uncovered_sites`: the candidate's shape key. */
  shape_key?: string;
  /** `dangling_ref`: the reference that is gone (a symbol id, a model name, a glob or a dependency). Untrusted text. */
  untrusted_ref?: string;
  /** `dangling_ref` of a renamed symbol: the new symbol id, still to go through gate and review. */
  fix?: string;
}

/** Which copy of the recipe and lock to judge: a layer's, or the one at a git ref (`recipe drift --base --head`). */
export type DriftSource = "main" | "working" | { ref: string };

export interface DriftOptions {
  /** Only `uncovered_sites` candidates with a site in one of these repo-relative files are reported. */
  files?: ReadonlySet<string>;
  /** A detection already computed for this store and lock; saves a second scan of every site. */
  detection?: RecipeDetection;
}

const REASON_ORDER = new Map<string, number>(DRIFT_REASONS.map((r, i) => [r, i]));
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function sortEntries(list: DriftEntry[]): DriftEntry[] {
  return list.sort(
    (a, b) =>
      cmp(a.rule_id, b.rule_id) ||
      (REASON_ORDER.get(a.reason) ?? 0) - (REASON_ORDER.get(b.reason) ?? 0) ||
      cmp(a.shape_key ?? "", b.shape_key ?? "") ||
      cmp(a.untrusted_ref ?? "", b.untrusted_ref ?? ""),
  );
}

const sourceOf = (s: DriftSource): RecipeSource => (typeof s === "string" ? { layer: s } : s);
const statsLayer = (s: DriftSource): "main" | "working" => (s === "working" ? "working" : "main");

interface StatRow {
  rule_id: string;
  matches: number;
  nodes: number;
  unreadable: number;
}

function ruleStatsOf(store: Store, layer: "main" | "working"): Map<string, StatRow> {
  const query = (l: string): StatRow[] =>
    store.db
      .prepare(
        "SELECT rule_id, matches, nodes, unreadable FROM recipe_rule_stats WHERE repo = ? AND layer = ?",
      )
      .all(store.repo(), l) as StatRow[];
  let rows = query(layer);
  if (rows.length === 0 && layer === "working") rows = query("main");
  return new Map(rows.map((r) => [r.rule_id, r]));
}

/** True when a rule's examples fail, or ast-grep (or the regex runner) rejects the rule, on this build. */
function examplesFail(rule: AnyRecipeRule): boolean {
  if (isTextRule(rule)) {
    const runner = new RegexRunner();
    try {
      const r = runTextExamples(runner, rule);
      return r.error !== undefined || r.failed.length > 0;
    } finally {
      runner.close();
    }
  }
  if (isGoRule(rule)) {
    if (!grammarAvailable(goPack)) return false;
    const r = runGoExamples(rule);
    return r.error !== undefined || r.failed.length > 0;
  }
  if (isCommonRule(rule)) {
    // A missing grammar says nothing about the rule.
    const r = runCommonExamples(rule);
    if (r.error?.includes("grammar is not available")) return false;
    return r.error !== undefined || r.failed.length > 0;
  }
  const r = runExamples(rule);
  return r.error !== undefined || r.failed.length > 0;
}

/** The model names a rule declares literally (`=Name`). */
function literalModels(rules: readonly AnyRecipeRule[]): Set<string> {
  const out = new Set<string>();
  for (const r of rules) {
    const model = (r.emit as { model?: unknown }).model;
    if (typeof model === "string" && model.startsWith("=")) out.add(model.slice(1).toLowerCase());
  }
  return out;
}

const WRAPPER_ANCHOR = (id: string): string => `recipe:wrapper:${id}`;

interface WrapperAnchor {
  exactHash: string;
  renamedHash?: string;
  family?: string;
}

/** What a rename of a wrapper symbol is matched by: its hashes and kind family while it exists (`recipe:wrapper:<id>`). */
export function recordWrapperAnchors(store: Store, recipe: Recipe | null): void {
  for (const w of recipe?.clientWrappers ?? []) {
    const s = store.getSymbol(w.symbol);
    if (!s) continue;
    const family = kindFamily(s.kind) ?? undefined;
    const value = JSON.stringify({
      exactHash: s.exactHash,
      ...(s.renamedHash ? { renamedHash: s.renamedHash } : {}),
      ...(family ? { family } : {}),
    } satisfies WrapperAnchor);
    if (store.getMeta(WRAPPER_ANCHOR(w.symbol)) !== value) store.setMeta(WRAPPER_ANCHOR(w.symbol), value);
  }
}

/** The one symbol that is the anchored wrapper under a new name or in a new place, as `reattachOverlay` finds it. */
function wrapperFix(store: Store, id: string): string | undefined {
  let anchor: WrapperAnchor | undefined;
  try {
    const raw = store.getMeta(WRAPPER_ANCHOR(id));
    anchor = raw ? (JSON.parse(raw) as WrapperAnchor) : undefined;
  } catch {
    anchor = undefined;
  }
  if (!anchor) return undefined;
  const byHash = idsByHash(store);
  const exact = (byHash.exact.get(anchor.exactHash) ?? []).filter((x) => x !== id);
  const found =
    exact.length > 0
      ? exact
      : renamedCandidates(store, byHash.renamed, id, anchor.renamedHash, anchor.family);
  return found.length === 1 ? found[0] : undefined;
}

function dependencyDeclared(rule: AnyRecipeRule, workspaces: readonly WorkspaceRecord[]): boolean {
  if (!rule.when?.dependency) return true;
  return workspaces.some((w) => whenApplies(rule.when, w, workspaces));
}

/** By path only, no file is read: text rules match the repo's listed files, the others the indexed ones. */
function globsMatchNothing(
  rule: AnyRecipeRule,
  repoPaths: () => readonly string[],
  files: readonly string[],
): boolean {
  if (!rule.files || rule.files.length === 0) return false;
  if (isTextRule(rule)) return !anyPathMatches(repoPaths(), rule.files);
  const globs = rule.files;
  return !files.some((f) => matchesAny(globs, f));
}

/** `recipe_rules.candidate` of the approved rules: which approved rule a candidate shape key belongs to. */
function ownersOf(store: Store, approved: ReadonlySet<string>): Map<string, string> {
  const rows = store.db
    .prepare(
      `SELECT rule_id, candidate FROM recipe_rules WHERE repo = ? AND state = 'approved' AND candidate LIKE 'shape:%'
       ORDER BY rule_id, revision`,
    )
    .all(store.repo()) as { rule_id: string; candidate: string }[];
  const out = new Map<string, string>();
  for (const r of rows) {
    const key = r.candidate.slice("shape:".length);
    if (approved.has(r.rule_id) && !out.has(key)) out.set(key, r.rule_id);
  }
  return out;
}

function siteExamples(store: Store, key: string, limit: number): { paths: string[]; examples: string[] } {
  const rows = store.db
    .prepare(
      "SELECT file_id, start_line FROM recipe_sites WHERE repo = ? AND layer = 'main' AND shape_key = ? ORDER BY file_id, start_line",
    )
    .all(store.repo(), key) as { file_id: string; start_line: number }[];
  return {
    paths: rows.map((r) => pathOfFileId(r.file_id)),
    examples: rows.slice(0, limit).map((r) => `${pathOfFileId(r.file_id)}:${r.start_line}`),
  };
}

/** The shape keys whose uncovered sites are not a candidate: dismissed (lock or meta) or recorded as a gap. */
const skippedKeys = (store: Store, lock: RecipeLock): Set<string> =>
  new Set([
    ...lock.dismissed,
    ...readRecipeList(store, dismissedMetaKey(store.repo())),
    ...readRecipeList(store, gapsMetaKey(store.repo())),
  ]);

/**
 * The drift of the recipe at `source` against its lock and the index (spec section 5). `[]` when there is no recipe or
 * no lock (a recipe with no lock is adopted for one release). A shell hash mismatch makes the whole recipe unapproved
 * and is the only entry. Otherwise: a rule whose hash differs is `rule_changed`; for the rest (approved) the other six
 * signals are looked for. Sorted by rule, reason, shape key.
 */
export function recipeDrift(
  store: Store,
  paths: CodePlumbPaths,
  source: DriftSource = "main",
  opts: DriftOptions = {},
): DriftEntry[] {
  const src = sourceOf(source);
  const recipe = loadRecipe(paths.root, src, { requireApproval: false }).recipe;
  const lock = loadRecipeLock(paths.root, src).lock;
  if (!recipe || !lock) return [];
  const out: DriftEntry[] = [];
  if (lock.shell.hash !== shellHash(recipe)) {
    return [{ rule_id: SHELL_RULE_ID, reason: "rule_changed", sites: 0 }];
  }

  const approved: { rule: AnyRecipeRule; entry: RecipeLock["rules"][string] }[] = [];
  for (const rule of recipe.rules) {
    const entry = lock.rules[rule.id];
    if (!entry) continue; // unapproved, not drift
    if (entry.hash !== ruleHash(rule)) out.push({ rule_id: rule.id, reason: "rule_changed", sites: 0 });
    else approved.push({ rule, entry });
  }

  if (lock.engine !== RECIPE_ENGINE_VERSION) {
    for (const a of approved) out.push({ rule_id: a.rule.id, reason: "engine_changed", sites: 0 });
  }
  for (const a of approved) {
    if (examplesFail(a.rule)) out.push({ rule_id: a.rule.id, reason: "example_failed", sites: 0 });
  }

  const stats = ruleStatsOf(store, statsLayer(source));
  if (stats.size > 0) {
    for (const { rule, entry } of approved) {
      const s = stats.get(rule.id);
      const matches = s?.matches ?? 0;
      const before = entry.evidence.matches;
      if (before >= MATCH_DROP_MIN && (matches === 0 || matches * 2 < before)) {
        out.push({ rule_id: rule.id, reason: "match_drop", sites: before });
      }
      if (s && s.nodes > 0 && s.unreadable / s.nodes > UNREADABLE_GROWTH_MAX) {
        out.push({ rule_id: rule.id, reason: "unreadable_growth", sites: s.unreadable });
      }
    }
  }

  // dangling_ref
  const workspaces = store.listWorkspaces();
  const files = store.mainFiles().map((f) => f.path);
  let listed: string[] | undefined;
  const repoPaths = (): readonly string[] => (listed ??= listRepoPaths(paths.root));
  for (const w of recipe.clientWrappers ?? []) {
    if (store.getSymbol(w.symbol) !== undefined) continue;
    const fix = wrapperFix(store, w.symbol);
    out.push({
      rule_id: SHELL_RULE_ID,
      reason: "dangling_ref",
      sites: 1,
      untrusted_ref: w.symbol,
      ...(fix ? { fix } : {}),
    });
  }
  const explicit = recipe.models?.explicit;
  if (explicit) {
    const declared = literalModels(recipe.rules);
    const tables = new Set(
      store.db
        .prepare("SELECT label FROM adapter_nodes WHERE layer = 'main' AND kind = 'table'")
        .all()
        .map((r) => String((r as { label: string }).label).toLowerCase()),
    );
    for (const [model, table] of Object.entries(explicit)) {
      if (!declared.has(model.toLowerCase()) && !tables.has(table.toLowerCase())) {
        out.push({ rule_id: SHELL_RULE_ID, reason: "dangling_ref", sites: 1, untrusted_ref: model });
      }
    }
  }
  for (const { rule } of approved) {
    if (workspaces.length > 0 && !dependencyDeclared(rule, workspaces)) {
      out.push({
        rule_id: rule.id,
        reason: "dangling_ref",
        sites: 1,
        untrusted_ref: (rule.when?.dependency ?? []).join(", "),
      });
    }
    if (files.length > 0 && globsMatchNothing(rule, repoPaths, files)) {
      out.push({
        rule_id: rule.id,
        reason: "dangling_ref",
        sites: 1,
        untrusted_ref: (rule.files ?? []).join(", "),
      });
    }
  }

  // uncovered_sites: a candidate, owned by an approved rule (then that rule is stale) or not (then a draft).
  const skipped = skippedKeys(store, lock);
  const owners = ownersOf(store, new Set(approved.map((a) => a.rule.id)));
  for (const c of (opts.detection ?? detectRecipe(store, lock)).candidates) {
    if (skipped.has(c.shapeKey)) continue;
    const at = siteExamples(store, c.shapeKey, EXAMPLES);
    if (opts.files && !at.paths.some((p) => opts.files?.has(p))) continue;
    out.push({
      rule_id: owners.get(c.shapeKey) ?? "",
      reason: "uncovered_sites",
      sites: c.sites,
      shape_key: c.shapeKey,
      examples: at.examples,
    });
  }
  return sortEntries(out);
}

/** The ids of the rules a drift list makes `stale`: every signal but `rule_changed`, which makes a rule unapproved. */
export function staleRuleIds(drift: readonly DriftEntry[]): string[] {
  return [
    ...new Set(
      drift
        .filter((d) => d.reason !== "rule_changed" && d.rule_id !== "" && d.rule_id !== SHELL_RULE_ID)
        .map((d) => d.rule_id),
    ),
  ].sort();
}

// ---------------------------------------------------------------------------------------------------------
// Work queue

/** `recipe_work` items drift owns: `update` items of `rule:<id>` and `review` items of `drift:<id>`. */
const updateId = (repo: string, rule: string, reason: string): string =>
  `update:${repo}:rule:${rule}:${reason}`;
const reviewId = (repo: string, rule: string, reason: string): string =>
  `review:${repo}:drift:${rule}:${reason}`;

interface WantedItem {
  task: "update" | "review";
  target: string;
  reasons: string;
  priority: number;
}

const REVIEW_PRIORITY: Partial<Record<DriftReason, number>> = { rule_changed: 100, engine_changed: 0 };

function wantedItems(repo: string, drift: readonly DriftEntry[]): Map<string, WantedItem> {
  const wanted = new Map<string, WantedItem>();
  const groups = new Map<string, DriftEntry[]>();
  for (const d of drift) {
    if (d.rule_id === "" && d.reason === "uncovered_sites") continue; // a draft item, made by the candidate sync
    const k = `${d.rule_id}\0${d.reason}`;
    groups.set(k, [...(groups.get(k) ?? []), d]);
  }
  for (const list of groups.values()) {
    const first = list[0] as DriftEntry;
    const review = first.reason === "rule_changed" || first.reason === "engine_changed";
    const reasons = JSON.stringify({
      reason: first.reason,
      rule_id: first.rule_id,
      sites: list.reduce((n, d) => n + d.sites, 0),
      examples: list.flatMap((d) => d.examples ?? []).slice(0, EXAMPLES),
      refs: list.flatMap((d) => (d.untrusted_ref ? [d.untrusted_ref] : [])),
      fixes: list.flatMap((d) => (d.fix ? [d.fix] : [])),
      shape_keys: list.flatMap((d) => (d.shape_key ? [d.shape_key] : [])),
    });
    if (review) {
      wanted.set(reviewId(repo, first.rule_id, first.reason), {
        task: "review",
        target: `drift:${first.rule_id}`,
        reasons,
        priority: REVIEW_PRIORITY[first.reason] ?? 0,
      });
    } else {
      wanted.set(updateId(repo, first.rule_id, first.reason), {
        task: "update",
        target: `rule:${first.rule_id}`,
        reasons,
        priority: Math.max(1, ...list.map((d) => d.sites)),
      });
    }
  }
  return wanted;
}

export interface DriftSync {
  drift: DriftEntry[];
  /** Items added or reopened. */
  added: number;
  /** Items closed because their signal cleared. */
  done: number;
}

/**
 * What heal runs after a re-index: recomputes the drift, then keeps `recipe_work` in step. An `update` item per
 * (rule, reason), a `review` item for `rule_changed` and `engine_changed` (low priority for the engine), and one
 * `draft` item per candidate no approved rule owns (the candidate sync of `recipe detect`). An item whose signal is
 * gone is closed; one that is claimed or failed keeps its state. Running it twice adds nothing. With `baseline` (the
 * first index of a store) it only records the wrapper anchors. Never calls a model.
 */
export function syncDriftWork(
  store: Store,
  paths: CodePlumbPaths,
  source: DriftSource = "main",
  opts: { baseline?: boolean } = {},
): DriftSync {
  const src = sourceOf(source);
  const recipe = loadRecipe(paths.root, src, { requireApproval: false }).recipe;
  recordWrapperAnchors(store, recipe);
  // The first index of a store has nothing to drift from; its candidates are `init`'s and `recipe detect`'s to queue.
  if (opts.baseline) return { drift: [], added: 0, done: 0 };
  const lock = loadRecipeLock(paths.root, src).lock;
  const detection = detectRecipe(store, lock);
  const drift = recipeDrift(store, paths, source, { detection });
  const repo = store.repo();
  const owned = new Set(
    drift.filter((d) => d.reason === "uncovered_sites" && d.rule_id !== "").map((d) => d.shape_key),
  );
  const draft = syncRecipeWork(store, {
    ...detection,
    candidates: detection.candidates.filter((c) => !owned.has(c.shapeKey)),
  });

  const wanted = wantedItems(repo, drift);
  const counts = store.tx(() => {
    const db = store.db;
    const get = db.prepare("SELECT status FROM recipe_work WHERE id = ?");
    const insert = db.prepare(
      "INSERT INTO recipe_work(id, repo, task, target, reasons, priority, status) VALUES (?, ?, ?, ?, ?, ?, 'pending')",
    );
    const refresh = db.prepare("UPDATE recipe_work SET reasons = ?, priority = ? WHERE id = ?");
    const reopen = db.prepare(
      "UPDATE recipe_work SET status = 'pending', reasons = ?, priority = ?, claimed_by = NULL, claimed_at = NULL WHERE id = ?",
    );
    let added = 0;
    for (const [id, w] of wanted) {
      const row = get.get(id) as { status: string } | undefined;
      if (!row) {
        insert.run(id, repo, w.task, w.target, w.reasons, w.priority);
        added++;
      } else if (row.status === "done") {
        reopen.run(w.reasons, w.priority, id);
        added++;
      } else if (row.status === "pending") refresh.run(w.reasons, w.priority, id);
    }
    const open = db
      .prepare(
        `SELECT id FROM recipe_work WHERE repo = ? AND status != 'done'
         AND ((task = 'update' AND target LIKE 'rule:%') OR (task = 'review' AND target LIKE 'drift:%'))`,
      )
      .all(repo) as { id: string }[];
    const finish = db.prepare("UPDATE recipe_work SET status = 'done', claimed_by = NULL WHERE id = ?");
    let done = 0;
    for (const { id } of open) {
      if (wanted.has(id)) continue;
      finish.run(id);
      done++;
    }
    return { added, done };
  });
  return { drift, added: counts.added + draft.added, done: counts.done + draft.done };
}

// ---------------------------------------------------------------------------------------------------------
// Two refs

export interface DriftBetween {
  base: DriftEntry[];
  head: DriftEntry[];
  /** In `head` and not in `base`. */
  introduced: DriftEntry[];
  /** In `base` and not in `head`. */
  resolved: DriftEntry[];
}

const entryKey = (d: DriftEntry): string =>
  [d.rule_id, d.reason, d.shape_key ?? "", d.untrusted_ref ?? ""].join("\0");

/** Repo-relative paths that differ between two refs (`git diff --name-only`); empty when git cannot say. */
function changedFilesBetween(root: string, base: string, head: string): Set<string> {
  try {
    const out = execFileSync("git", ["diff", "--name-only", "-z", "--no-renames", base, head], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 1 << 26,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return new Set(out.split("\0").filter(Boolean));
  } catch {
    return new Set();
  }
}

/**
 * `codeplumb recipe drift --base --head`: indexes nothing. It reads the recipe and the lock of each ref with `git show`
 * and judges both against the store's sites and rule counts; `uncovered_sites` is limited to candidates with a site in
 * a file the two refs differ in. Stale rules stay applied; `rule_changed` rules are unapproved.
 */
export function recipeDriftBetween(
  store: Store,
  paths: CodePlumbPaths,
  base: string,
  head: string,
): DriftBetween {
  const opts = { files: changedFilesBetween(paths.root, base, head) };
  const b = recipeDrift(store, paths, { ref: base }, opts);
  const h = recipeDrift(store, paths, { ref: head }, opts);
  const inBase = new Set(b.map(entryKey));
  const inHead = new Set(h.map(entryKey));
  return {
    base: b,
    head: h,
    introduced: h.filter((d) => !inBase.has(entryKey(d))),
    resolved: b.filter((d) => !inHead.has(entryKey(d))),
  };
}
