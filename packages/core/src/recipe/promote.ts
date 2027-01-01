import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadConfig } from "../config/index.js";
import type { CodePlumbPaths } from "../paths/index.js";
import { openStore, type Store } from "../store/index.js";
import { type GateDeps, type GateReport, runGate } from "./gate.js";
import { parseRecipe, RECIPE_PATH } from "./load.js";
import {
  canonicalJson,
  parseRecipeLock,
  RECIPE_ENGINE_VERSION,
  RECIPE_LOCK_PATH,
  type RecipeLock,
  ruleHash,
  ruleStates,
  serializeLock,
  shellHash,
} from "./lock.js";
import { type MissingRouter, missingRouters } from "./templates.js";
import { type Flag, flaggedRules } from "./work.js";

/** Writes `text` to `file` through a temp file in the same directory, then renames it over `file`. */
export function writeFileAtomic(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, text, { flag: "wx" });
  renameSync(tmp, file);
}

function headSha(root: string): string {
  try {
    const out = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (/^[0-9a-f]{40}$/.test(out)) return out;
  } catch {
    // no commit yet
  }
  return "0".repeat(40);
}

/**
 * The lock after approving `adopt` (rule ids with their gate reports). Entries are replaced per rule; a changed shell
 * drops every other entry, since the shell edit made them unapproved and adopting one rule must not revive the rest.
 */
export function adoptIntoLock(
  prev: RecipeLock | null,
  recipe: NonNullable<ReturnType<typeof parseRecipe>["recipe"]>,
  adopt: GateReport["rules"],
  sha: string,
): RecipeLock {
  const shell = shellHash(recipe);
  const shellSame = prev !== null && prev.shell.hash === shell;
  const rules: RecipeLock["rules"] = shellSame && prev ? { ...prev.rules } : {};
  const known = new Set(recipe.rules.map((r) => r.id));
  for (const id of Object.keys(rules)) if (!known.has(id)) delete rules[id];
  for (const g of adopt) {
    const rule = recipe.rules.find((r) => r.id === g.id);
    if (!rule) continue;
    rules[g.id] = {
      hash: ruleHash(rule),
      revision: (prev?.rules[g.id]?.revision ?? 0) + 1,
      origin: "human",
      drafted: {},
      review: { by: "human", independent: false, sampled: 0, correct: 0 },
      evidence: { sha, matches: g.matches - g.inTests, nodes: { ...g.nodes } },
    };
  }
  const sorted: RecipeLock["rules"] = {};
  for (const id of Object.keys(rules).sort()) sorted[id] = rules[id] as RecipeLock["rules"][string];
  return {
    version: 1,
    engine: RECIPE_ENGINE_VERSION,
    shell: {
      hash: shell,
      revision: shellSame && prev ? prev.shell.revision : (prev?.shell.revision ?? 0) + 1,
    },
    rules: sorted,
    dismissed: prev?.dismissed ?? [],
  };
}

export interface AdoptResult {
  /** The gate report of the rules that were put through it. */
  report: GateReport;
  /** Ids written to the lock. */
  adopted: string[];
  /** Named ids that are not in the recipe. */
  unknown: string[];
  /** Named ids that were already approved and left alone. */
  alreadyApproved: string[];
  /** True when the lock file was written. */
  wrote: boolean;
  errors: string[];
  /** Adopted rules that a reviewer asked to revise; absent when there is none. */
  flagged?: Flag[];
}

/** The reviewer's flags on `ids`, from the store; empty without a store. */
function flagsOf(paths: CodePlumbPaths, ids: readonly string[]): Flag[] {
  const store = openOf(paths);
  if (!store) return [];
  try {
    return flaggedRules(store)
      .filter((r) => ids.includes(r.rule_id))
      .map(({ rule, shell, ...flag }) => flag);
  } finally {
    store.close();
  }
}

/**
 * `codeplumb recipe adopt`: gates the unapproved rules of `.codeplumb/recipe.json` (or those named) as a human's and
 * writes their lock entries. Writes nothing when a named rule fails the gate or is unknown; never runs git writes.
 */
export async function adoptRecipe(
  paths: CodePlumbPaths,
  opts: { ruleIds?: readonly string[] } = {},
  deps: GateDeps = {},
): Promise<AdoptResult> {
  const empty: GateReport = { rules: [], nodesHash: "" };
  const fail = (errors: string[], extra: Partial<AdoptResult> = {}): AdoptResult => ({
    report: empty,
    adopted: [],
    unknown: [],
    alreadyApproved: [],
    wrote: false,
    errors,
    ...extra,
  });
  let text: string;
  try {
    text = readFileSync(join(paths.root, RECIPE_PATH), "utf8");
  } catch {
    return fail([`cannot read ${RECIPE_PATH}`]);
  }
  const loaded = parseRecipe(text);
  const recipe = loaded.recipe;
  if (!recipe) return fail(loaded.errors);

  let prev: RecipeLock | null = null;
  try {
    const parsed = parseRecipeLock(readFileSync(join(paths.root, RECIPE_LOCK_PATH), "utf8"));
    prev = parsed.lock;
  } catch {
    // no lock yet
  }
  const states = ruleStates(recipe, prev);
  const ids = recipe.rules.map((r) => r.id);
  const named = opts.ruleIds && opts.ruleIds.length > 0 ? [...new Set(opts.ruleIds)] : undefined;
  const unknown = (named ?? []).filter((id) => !ids.includes(id));
  if (unknown.length > 0)
    return fail(
      unknown.map((id) => `no rule ${id} in ${RECIPE_PATH}`),
      { unknown },
    );
  const alreadyApproved = (named ?? []).filter((id) => states.get(id) === "approved");
  const todo = (named ?? ids).filter((id) => states.get(id) !== "approved");
  if (todo.length === 0) return fail([], { alreadyApproved });

  const config = loadConfig(paths);
  const report = await runGate(
    paths,
    text,
    {
      origin: "human",
      ruleIds: todo,
      approvedIds: ids.filter((id) => states.get(id) === "approved"),
      minMatches: config.recipes.minMatches,
    },
    deps,
  );
  const passed = report.rules.filter((r) => r.passed);
  const failed = report.rules.filter((r) => !r.passed);
  if (named && failed.length > 0) return { ...fail([]), report, alreadyApproved };
  if (passed.length === 0) return { ...fail([]), report, alreadyApproved };

  const lock = adoptIntoLock(prev, recipe, passed, headSha(paths.root));
  writeFileAtomic(join(paths.root, RECIPE_LOCK_PATH), serializeLock(lock));
  const adopted = passed.map((r) => r.id);
  const flagged = flagsOf(paths, adopted);
  return {
    report,
    adopted,
    unknown: [],
    alreadyApproved,
    wrote: true,
    errors: [],
    ...(flagged.length > 0 ? { flagged } : {}),
  };
}

// ---- promote / reject (spec section 5, "Recipe lock", and section 10) ----

type Json = Record<string, unknown>;
const asObj = (v: unknown): Json | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Json) : undefined;

interface StoredRule {
  rule_id: string;
  revision: number;
  body: string;
  shell: string | null;
  origin: "template" | "model" | "human";
  gate: string | null;
  review: string | null;
  drafted_by: string | null;
  reviewed_by: string | null;
}

const MODELS = ["haiku", "sonnet", "opus"] as const;
const modelIn = (s: string | null): (typeof MODELS)[number] | undefined =>
  s === null ? undefined : MODELS.find((m) => s.toLowerCase().includes(m));
const num = (v: unknown): number => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : 0);
const parseJson = (s: string | null): unknown => {
  try {
    return s === null ? undefined : JSON.parse(s);
  } catch {
    return undefined;
  }
};

/** The lock entry's provenance for a stored rule: enums, integers and hex only. */
function lockEntry(
  row: StoredRule,
  rule: Parameters<typeof ruleHash>[0],
  revision: number,
  sha: string,
): RecipeLock["rules"][string] {
  const gate = asObj(parseJson(row.gate));
  const review = asObj(parseJson(row.review));
  const nodes: Record<string, number> = {};
  for (const [k, v] of Object.entries(asObj(gate?.nodes) ?? {})) if (k && num(v) > 0) nodes[k] = num(v);
  const template = row.drafted_by?.startsWith("template:") ? row.drafted_by.slice("template:".length) : "";
  const draftedModel = modelIn(row.drafted_by);
  const reviewModel = modelIn(row.reviewed_by);
  const drafted: RecipeLock["rules"][string]["drafted"] = {};
  if (template) drafted.template = template;
  if (draftedModel && row.origin === "model") drafted.model = draftedModel;
  const byModel = row.reviewed_by !== null;
  return {
    hash: ruleHash(rule),
    revision,
    origin: row.origin,
    drafted,
    review: {
      by: byModel ? "model" : "human",
      ...(reviewModel ? { model: reviewModel } : {}),
      independent: byModel && row.reviewed_by !== row.drafted_by && review?.independent !== false,
      sampled: num(review?.sampled),
      correct: num(review?.correct),
    },
    evidence: { sha, matches: Math.max(num(gate?.matches) - num(gate?.inTests), 0), nodes },
  };
}

export interface FileChange {
  path: string;
  /** The text before (null for a file that does not exist) and after. */
  before: string | null;
  after: string;
}

export interface PromoteResult {
  /** Rule ids written to the recipe as new rules, and rules whose body was replaced. */
  added: string[];
  updated: string[];
  /** Files that change (written when `wrote`, else what `--dry-run` would write). */
  changes: FileChange[];
  /** Rules in the recipe that stay unapproved because the lock has no entry for them. */
  unlocked: string[];
  /** Router rules the recipe lacks while template rules that need them are written; absent when there is none. */
  unrouted?: MissingRouter[];
  wrote: boolean;
  dryRun: boolean;
  errors: string[];
}

const readOpt = (file: string): string | null => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

/** Shell keys in a stable order: `version`, `helpers`, the rest sorted, then `rules`. */
function recipeText(shell: Json, rules: unknown[]): string {
  const rest = Object.keys(shell)
    .filter((k) => k !== "version" && k !== "helpers" && k !== "rules")
    .sort();
  const out: Json = { version: 1, helpers: shell.helpers ?? [] };
  for (const k of rest) out[k] = shell[k];
  out.rules = rules;
  return `${JSON.stringify(out, null, 2)}\n`;
}

const sortedById = (rules: unknown[]): unknown[] =>
  [...rules].sort((a, b) => {
    const x = String(asObj(a)?.id ?? "");
    const y = String(asObj(b)?.id ?? "");
    return x < y ? -1 : x > y ? 1 : 0;
  });

function openOf(paths: CodePlumbPaths): Store | null {
  if (!existsSync(paths.dbPath)) return null;
  return openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
}

/**
 * `codeplumb recipe promote`: writes every store-approved, not-yet-promoted rule into `.codeplumb/recipe.json` and its
 * lock entry into `.codeplumb/recipe.lock.json` (temp file then rename; rules and entries sorted by id), and marks the
 * stored rules `promoted`. A shell key two rules need with different values stops it with nothing written. Never runs
 * a git write command.
 */
export function promoteRecipe(paths: CodePlumbPaths, opts: { dryRun?: boolean } = {}): PromoteResult {
  const dryRun = opts.dryRun === true;
  const result: PromoteResult = {
    added: [],
    updated: [],
    changes: [],
    unlocked: [],
    wrote: false,
    dryRun,
    errors: [],
  };
  const store = openOf(paths);
  if (!store) return result;
  try {
    const repo = store.repo();
    const approved = store.db
      .prepare(
        `SELECT rule_id, revision, body, shell, origin, gate, review, drafted_by, reviewed_by
         FROM recipe_rules WHERE repo = ? AND state = 'approved' AND promoted = 0 ORDER BY rule_id, revision`,
      )
      .all(repo) as StoredRule[];
    const latest = new Map<string, StoredRule>();
    for (const r of approved) latest.set(r.rule_id, r);
    const rows = [...latest.values()];
    if (rows.length === 0) return result;

    const recipeFile = join(paths.root, RECIPE_PATH);
    const lockFile = join(paths.root, RECIPE_LOCK_PATH);
    const beforeRecipe = readOpt(recipeFile);
    const beforeLock = readOpt(lockFile);
    const shell: Json = {};
    let rules: unknown[] = [];
    if (beforeRecipe !== null) {
      const raw = asObj(parseJson(beforeRecipe));
      if (!raw || !Array.isArray(raw.rules)) return { ...result, errors: [`cannot read ${RECIPE_PATH}`] };
      const { rules: r, ...rest } = raw;
      Object.assign(shell, rest);
      rules = r;
    }
    const owner = new Map<string, string>();
    for (const k of Object.keys(shell)) owner.set(k, RECIPE_PATH);
    for (const row of rows) {
      const theirs = asObj(parseJson(row.shell)) ?? {};
      for (const [k, v] of Object.entries(theirs)) {
        if (k === "rules") continue;
        if (k === "helpers" && Array.isArray(v) && (!(k in shell) || Array.isArray(shell[k]))) {
          // helpers are a set: the shell holds the union, existing entries first, new ones sorted.
          const have = Array.isArray(shell[k]) ? (shell[k] as unknown[]) : [];
          const seen = new Set(have.map((h) => canonicalJson(h)));
          const fresh = v
            .filter((h) => !seen.has(canonicalJson(h)))
            .sort((a, b) => (canonicalJson(a) < canonicalJson(b) ? -1 : 1));
          const added: unknown[] = [];
          for (const h of fresh) {
            const c = canonicalJson(h);
            if (seen.has(c)) continue;
            seen.add(c);
            added.push(h);
          }
          shell[k] = [...have, ...added];
          if (!owner.has(k)) owner.set(k, row.rule_id);
          continue;
        }
        if (k in shell && canonicalJson(shell[k]) !== canonicalJson(v)) {
          const other = owner.get(k) === RECIPE_PATH ? RECIPE_PATH : `rule ${owner.get(k)}`;
          return {
            ...result,
            errors: [
              `shell key "${k}" conflicts: rule ${row.rule_id} needs a different value than ${other}; nothing written`,
            ],
          };
        }
        if (!(k in shell)) {
          shell[k] = v;
          owner.set(k, row.rule_id);
        }
      }
    }

    if (!("version" in shell)) shell.version = 1;
    if (!("helpers" in shell)) shell.helpers = [];

    const prevLock = beforeLock === null ? null : parseRecipeLock(beforeLock).lock;
    const before = beforeRecipe === null ? null : parseRecipe(beforeRecipe).recipe;
    const prevOk = prevLock !== null && before !== null && prevLock.shell.hash === shellHash(before);

    const byId = new Map<string, unknown>();
    for (const r of rules) byId.set(String(asObj(r)?.id ?? ""), r);
    for (const row of rows) {
      const body = parseJson(row.body);
      if (!asObj(body)) return { ...result, errors: [`rule ${row.rule_id}: stored body is not a rule`] };
      (byId.has(row.rule_id) ? result.updated : result.added).push(row.rule_id);
      byId.set(row.rule_id, body);
    }
    const afterRecipe = recipeText(shell, sortedById([...byId.values()]));
    const loaded = parseRecipe(afterRecipe);
    if (!loaded.recipe) return { ...result, errors: loaded.errors };
    const recipe = loaded.recipe;
    const parsedRules = new Map(recipe.rules.map((r) => [r.id, r]));

    const sha = headSha(paths.root);
    const lockRules: RecipeLock["rules"] = {};
    if (prevOk && prevLock) {
      // The shell grew by union: rules the old lock approved stay approved under the new shell hash.
      for (const [id, e] of Object.entries(prevLock.rules)) {
        const kept = parsedRules.get(id);
        if (kept && ruleHash(kept) === e.hash) lockRules[id] = e;
      }
    }
    for (const row of rows) {
      const rule = parsedRules.get(row.rule_id);
      if (!rule)
        return {
          ...result,
          errors: [`rule ${row.rule_id} does not pass the recipe schema; nothing written`],
        };
      lockRules[row.rule_id] = lockEntry(row, rule, (prevLock?.rules[row.rule_id]?.revision ?? 0) + 1, sha);
    }
    const hash = shellHash(recipe);
    const lockOut: RecipeLock = {
      version: 1,
      engine: RECIPE_ENGINE_VERSION,
      shell: {
        hash,
        revision:
          prevLock && prevLock.shell.hash === hash
            ? prevLock.shell.revision
            : (prevLock?.shell.revision ?? 0) + 1,
      },
      rules: Object.fromEntries(
        Object.keys(lockRules)
          .sort()
          .map((id) => [id, lockRules[id]]),
      ) as RecipeLock["rules"],
      dismissed: prevLock?.dismissed ?? [],
    };
    const afterLock = serializeLock(lockOut);
    result.unlocked = recipe.rules.map((r) => r.id).filter((id) => lockOut.rules[id] === undefined);
    const unrouted = missingRouters(
      rows.filter((r) => r.origin === "template").map((r) => r.rule_id),
      [...byId].filter(([id]) => lockOut.rules[id] !== undefined).map(([, body]) => body),
    );
    if (unrouted.length > 0) result.unrouted = unrouted;
    if (beforeRecipe !== afterRecipe)
      result.changes.push({ path: RECIPE_PATH, before: beforeRecipe, after: afterRecipe });
    if (beforeLock !== afterLock)
      result.changes.push({ path: RECIPE_LOCK_PATH, before: beforeLock, after: afterLock });
    if (dryRun) return result;

    for (const c of result.changes) writeFileAtomic(join(paths.root, c.path), c.after);
    store.tx(() => {
      const mark = store.db.prepare(
        "UPDATE recipe_rules SET promoted = 1 WHERE repo = ? AND rule_id = ? AND state = 'approved' AND revision <= ?",
      );
      for (const row of rows) mark.run(repo, row.rule_id, row.revision);
    });
    result.wrote = true;
    return result;
  } finally {
    store.close();
  }
}

export interface RejectResult {
  ruleId: string;
  /** Stored proposed or approved revisions marked rejected. */
  rejectedInStore: number;
  /** True when the rule was removed from `.codeplumb/recipe.json` (and its lock entry). */
  removed: boolean;
  errors: string[];
}

/**
 * `codeplumb recipe reject <rule-id>`: marks the stored proposed (or approved) revisions of a rule rejected and closes
 * their review items; removes the rule from the recipe file and its entry from the lock. Never runs a git write command.
 */
export function rejectRule(paths: CodePlumbPaths, ruleId: string): RejectResult {
  const out: RejectResult = { ruleId, rejectedInStore: 0, removed: false, errors: [] };
  const store = openOf(paths);
  if (store) {
    try {
      const repo = store.repo();
      store.tx(() => {
        const r = store.db
          .prepare(
            "UPDATE recipe_rules SET state = 'rejected' WHERE repo = ? AND rule_id = ? AND state IN ('proposed','approved')",
          )
          .run(repo, ruleId);
        out.rejectedInStore = Number(r.changes);
        store.db
          .prepare(
            "UPDATE recipe_work SET status = 'done', claimed_by = NULL WHERE repo = ? AND task = 'review' AND (target = ? OR target LIKE ? ESCAPE '\\') AND status <> 'done'",
          )
          // Any revision, and a template review queued without one.
          .run(repo, `rule:${ruleId}`, `rule:${ruleId.replace(/[\\%_]/g, "\\$&")}@%`);
      });
    } finally {
      store.close();
    }
  }
  const recipeFile = join(paths.root, RECIPE_PATH);
  const text = readOpt(recipeFile);
  const raw = text === null ? undefined : asObj(parseJson(text));
  if (raw && Array.isArray(raw.rules) && raw.rules.some((r) => asObj(r)?.id === ruleId)) {
    const { rules, ...rest } = raw;
    const left = (rules as unknown[]).filter((r) => asObj(r)?.id !== ruleId);
    writeFileAtomic(recipeFile, recipeText({ version: 1, helpers: [], ...rest }, left));
    const lockFile = join(paths.root, RECIPE_LOCK_PATH);
    const lockText = readOpt(lockFile);
    const lock = lockText === null ? null : parseRecipeLock(lockText).lock;
    if (lock?.rules[ruleId]) {
      const { [ruleId]: _gone, ...rest2 } = lock.rules;
      writeFileAtomic(lockFile, serializeLock({ ...lock, rules: rest2 }));
    }
    out.removed = true;
  }
  if (out.rejectedInStore === 0 && !out.removed) out.errors.push(`no proposed or approved rule ${ruleId}`);
  return out;
}

/** A line diff of `before` to `after`: the changed region only, with ` `, `-` and `+` prefixes. */
export function lineDiff(path: string, before: string | null, after: string): string[] {
  const a = before === null ? [] : before.split("\n");
  const b = after.split("\n");
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let e = 0;
  while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
  const x = a.slice(s, a.length - e);
  const y = b.slice(s, b.length - e);
  const lines = [`--- ${before === null ? "/dev/null" : path}`, `+++ ${path}`, `@@ line ${s + 1} @@`];
  if (x.length * y.length > 4_000_000) return [...lines, ...x.map((l) => `-${l}`), ...y.map((l) => `+${l}`)];
  const t: number[][] = Array.from({ length: x.length + 1 }, () => new Array<number>(y.length + 1).fill(0));
  const at = (i: number, j: number): number => t[i]?.[j] ?? 0;
  for (let i = x.length - 1; i >= 0; i--)
    for (let j = y.length - 1; j >= 0; j--)
      (t[i] as number[])[j] = x[i] === y[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
  let i = 0;
  let j = 0;
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && x[i] === y[j]) {
      lines.push(` ${x[i]}`);
      i++;
      j++;
    } else if (j < y.length && (i >= x.length || at(i, j + 1) >= at(i + 1, j))) lines.push(`+${y[j++]}`);
    else lines.push(`-${x[i++]}`);
  }
  return lines;
}
