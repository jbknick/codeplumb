import { join } from "node:path";
import { pathOfFileId } from "../ids.js";
import type { CodePlumbPaths } from "../paths/index.js";
import type { Store } from "../store/index.js";
import {
  formatSafeSchemaIssues,
  GATE_FIX,
  type GateDeps,
  type GateName,
  type GateOptions,
  type GateReport,
  type GateSite,
  runGate,
} from "./gate.js";
import { loadRecipe } from "./load.js";
import { loadRecipeLock, RECIPE_LOCK_PATH, ruleHash, serializeLock } from "./lock.js";
import { writeFileAtomic } from "./promote.js";
import { RecipeShellSchema, ruleSchemaFor } from "./schema.js";
import { getRecipeWork, MAX_DRAFT_ATTEMPTS, ruleTarget } from "./work.js";

/**
 * Draft submission (spec section 5, "Recipe work queue"): the host runs the gate over what a worker submits and stores
 * the passing rules as `proposed`. A response never carries rule text or code: a rejection is a fixed gate name and the
 * fixed fix text of that gate, and a rule id is shown only when it fits the id pattern.
 */
export type DraftSkip = "not_a_pattern" | "cannot_express";
export type DraftInput = { rules: unknown[]; shell?: unknown } | { skip: DraftSkip };

export interface DraftAccepted {
  rule_id: string;
  state: "proposed";
}
export interface DraftRejected {
  rule_id: string;
  gate: GateName;
  fix: string;
  /** Safe failing schema field paths and allowed values when `gate === "schema"`. Never echoes submitted values. */
  schema_errors?: string[];
  resubmit: boolean;
}
export interface DraftResult {
  accepted: DraftAccepted[];
  rejected: DraftRejected[];
  /** The item after this call: `claimed` (resubmit allowed), `done` or `failed`. */
  status?: "claimed" | "done" | "failed";
  skipped?: DraftSkip;
  /** A fixed code when the call was refused before anything ran. */
  error?: "unknown_item" | "not_claimed" | "not_draft" | "bad_input";
}

export interface DraftOptions {
  /** The worker that submits; it is recorded as `drafted_by` and must hold the claim. */
  workerId: string;
  /** The gate's `minMatches` (default 2). */
  minMatches?: number;
}

/** Keys of the `meta` rows that hold what a skip recorded: shape keys for the lock's `dismissed` list, and gaps. */
export const dismissedMetaKey = (repo: string): string => `recipe:dismissed:${repo}`;
export const gapsMetaKey = (repo: string): string => `recipe:gaps:${repo}`;

/**
 * The `meta` row of the request sites a kept template rule covers: `{ <rule id>: { <path>: { hash, lines } } }`, with the
 * content hash of the file the lines were read from. A rule that is still `proposed` holds them against the candidate
 * detector, for a file whose hash is still that one; a changed file, a rejected rule and an approved one (the lock of the
 * main layer names it, so its own edges cover them) hold nothing.
 */
export const templateSitesMetaKey = (repo: string): string => `recipe:template-sites:${repo}`;

export type TemplateSites = Map<string, Map<string, { hash: string; lines: number[] }>>;

export function readTemplateSites(store: Store): TemplateSites {
  const out: TemplateSites = new Map();
  try {
    const v: unknown = JSON.parse(store.getMeta(templateSitesMetaKey(store.repo())) ?? "{}");
    if (!v || typeof v !== "object" || Array.isArray(v)) return out;
    for (const [id, files] of Object.entries(v)) {
      if (!files || typeof files !== "object" || Array.isArray(files)) continue;
      const byPath = new Map<string, { hash: string; lines: number[] }>();
      for (const [path, e] of Object.entries(files as Record<string, unknown>)) {
        const o = e as { hash?: unknown; lines?: unknown } | null;
        if (typeof o?.hash === "string" && Array.isArray(o.lines))
          byPath.set(path, { hash: o.hash, lines: o.lines.filter((n): n is number => Number.isInteger(n)) });
      }
      out.set(id, byPath);
    }
  } catch {
    // an unreadable row holds nothing
  }
  return out;
}

export function writeTemplateSites(store: Store, sites: TemplateSites): void {
  const o: Record<string, Record<string, { hash: string; lines: number[] }>> = {};
  for (const [id, byPath] of sites) if (byPath.size > 0) o[id] = Object.fromEntries(byPath);
  store.setMeta(templateSitesMetaKey(store.repo()), JSON.stringify(o));
}

export function readRecipeList(store: Store, key: string): string[] {
  try {
    const v: unknown = JSON.parse(store.getMeta(key) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function addToList(store: Store, key: string, value: string): void {
  const list = readRecipeList(store, key);
  if (!list.includes(value)) store.setMeta(key, JSON.stringify([...list, value].sort()));
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_RULES = 20;

/** Probe id to the node kinds a probe site may stand for (the gate's `scope` compares kinds). */
const KINDS_OF_PROBE: Record<string, string[]> = {
  "http-call": ["endpoint", "router", "middleware"],
  "http-request": ["request"],
  "http-decorator": ["endpoint", "router", "middleware"],
  "http-export": ["endpoint", "route"],
  "sql-text": ["table", "read", "write"],
  "access-call": ["read", "write", "table"],
  "schema-block": ["table"],
  "schema-decl": ["table"],
};

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

interface SiteRow {
  file_id: string;
  probe: string;
  start_line: number;
  end_line: number;
}

export function probeSites(store: Store, shapeKey?: string): { all: GateSite[]; candidate: GateSite[] } {
  const rows = store.db
    .prepare(
      `SELECT file_id, probe, start_line, end_line, shape_key FROM recipe_sites WHERE repo = ? AND layer = 'main'`,
    )
    .all(store.repo()) as (SiteRow & { shape_key: string })[];
  const all: GateSite[] = [];
  const candidate: GateSite[] = [];
  for (const r of rows) {
    const file = pathOfFileId(r.file_id);
    for (const kind of KINDS_OF_PROBE[r.probe] ?? []) {
      all.push({ file, line: r.start_line, endLine: r.end_line, kind });
    }
    if (shapeKey !== undefined && r.shape_key === shapeKey) {
      candidate.push({ file, line: r.start_line, endLine: r.end_line });
    }
  }
  return { all, candidate };
}

function rejectedFor(
  report: GateReport | undefined,
  id: string,
  resubmit: boolean,
  fallbackSchemaErrors?: string[],
): DraftRejected {
  const entry = report?.rules.find((r) => r.id === id);
  const gate = entry?.failed[0] ?? "schema";
  const schemaErrors = gate === "schema" ? (entry?.schemaErrors ?? fallbackSchemaErrors) : undefined;
  return {
    rule_id: id,
    gate,
    fix: GATE_FIX[gate],
    ...(schemaErrors && schemaErrors.length > 0 ? { schema_errors: schemaErrors } : {}),
    resubmit,
  };
}

/**
 * Runs the gate over the submitted rules and stores the passing ones as `proposed` with a `review` item each. 3
 * attempts per item (an attempt is a submit with a rejection), then the item is `failed`. A skip closes the item.
 */
export async function submitDraft(
  store: Store,
  paths: CodePlumbPaths,
  workId: string,
  input: DraftInput,
  opts: DraftOptions,
  deps: GateDeps = {},
): Promise<DraftResult> {
  const none = { accepted: [], rejected: [] };
  const item = getRecipeWork(store, workId);
  if (!item) return { ...none, error: "unknown_item" };
  if (item.task === "review") return { ...none, error: "not_draft" };
  if (item.status !== "claimed" || item.claimedBy !== opts.workerId) return { ...none, error: "not_claimed" };
  const repo = store.repo();

  if ("skip" in input) {
    if (input.skip !== "not_a_pattern" && input.skip !== "cannot_express")
      return { ...none, error: "bad_input" };
    const key = item.target.replace(/^(shape|explore|rule):/, "");
    addToList(store, input.skip === "not_a_pattern" ? dismissedMetaKey(repo) : gapsMetaKey(repo), key);
    // Only a real shape key may enter the lock's `dismissed` list (hex only); other items keep the meta record alone.
    const shape = /^shape:([0-9a-f]+)$/.exec(item.target)?.[1];
    if (input.skip === "not_a_pattern" && shape !== undefined) {
      const { lock } = loadRecipeLock(paths.root, { layer: "working" });
      if (lock && !lock.dismissed.includes(shape)) {
        const next = { ...lock, dismissed: [...lock.dismissed, shape].sort() };
        writeFileAtomic(join(paths.root, RECIPE_LOCK_PATH), serializeLock(next));
      }
    }
    store.db.prepare("UPDATE recipe_work SET status = 'done', claimed_by = NULL WHERE id = ?").run(workId);
    return { ...none, status: "done", skipped: input.skip };
  }
  if (!Array.isArray(input.rules)) return { ...none, error: "bad_input" };

  const submitted = input.rules.slice(0, MAX_RULES);
  const idOf = (r: unknown, i: number): string => {
    const id = asRecord(r)?.id;
    return typeof id === "string" && SAFE_ID.test(id) ? id : `#${i + 1}`;
  };
  const ids = submitted.map(idOf);
  const underUpdate = item.task === "update" ? item.target.replace(/^rule:/, "").replace(/@\d+$/, "") : "";

  const existing = loadRecipe(paths.root, { layer: "working" }, { requireApproval: false }).recipe;
  const shellIn = asRecord(input.shell) ?? (existing ? { ...existing, rules: [] } : undefined);
  const shellParsed = RecipeShellSchema.safeParse({ version: 1, helpers: [], ...shellIn, rules: [] });
  const stored = store.db
    .prepare("SELECT rule_id FROM recipe_rules WHERE repo = ? AND state IN ('proposed','approved')")
    .all(repo) as { rule_id: string }[];
  const taken = [
    ...new Set([...(existing?.rules.map((r) => r.id) ?? []), ...stored.map((s) => s.rule_id)]),
  ].filter((id) => id !== underUpdate);

  let report: GateReport | undefined;
  let passing = new Set<string>();
  if (shellParsed.success && submitted.length > 0) {
    const keep = (existing?.rules ?? []).filter((r) => !ids.includes(r.id));
    const text = JSON.stringify({ ...shellParsed.data, rules: [...keep, ...submitted] });
    const shapeKey = item.target.startsWith("shape:") ? item.target.slice("shape:".length) : undefined;
    const sites = probeSites(store, shapeKey);
    const nodes = store.mainAdapterNodes().map((n) => ({
      id: n.id,
      label: n.label,
      kind: n.kind,
      file: pathOfFileId(n.fileId),
    }));
    const gateOpts: GateOptions = {
      ruleIds: ids,
      origin: "model",
      candidateSites: sites.candidate,
      probeSites: sites.all,
      otherNodes: nodes,
      takenIds: taken,
      minMatches: opts.minMatches ?? 2,
    };
    report = await runGate(paths, text, gateOpts, deps);
    passing = new Set(report.rules.filter((r) => r.passed).map((r) => r.id));
  }

  const attempts = item.attempts + 1;
  const rejectedIds = ids.filter((id) => !passing.has(id));
  const accepted: DraftAccepted[] = [];
  const shellErrors = shellParsed.success ? undefined : formatSafeSchemaIssues(shellParsed.error);
  const failedNow = (rejectedIds.length > 0 || submitted.length === 0) && attempts >= MAX_DRAFT_ATTEMPTS;
  const rejected: DraftRejected[] = rejectedIds.map((id) => rejectedFor(report, id, !failedNow, shellErrors));
  if (submitted.length === 0)
    rejected.push(rejectedFor(report, "#1", !failedNow, shellErrors ?? ["rules: must have at least 1"]));

  store.tx(() => {
    const shell = shellParsed.success ? JSON.stringify(shellParsed.data) : "";
    submitted.forEach((raw, i) => {
      const id = ids[i] as string;
      if (!passing.has(id)) return;
      const parsed = ruleSchemaFor(raw as Record<string, unknown>).safeParse(raw);
      if (!parsed.success) return;
      const rev =
        ((
          store.db
            .prepare("SELECT MAX(revision) AS m FROM recipe_rules WHERE repo = ? AND rule_id = ?")
            .get(repo, id) as { m: number | null }
        ).m ?? 0) + 1;
      store.db
        .prepare(
          `INSERT INTO recipe_rules(repo, rule_id, revision, rule_hash, body, shell, state, origin, candidate, gate, drafted_by)
           VALUES (?, ?, ?, ?, ?, ?, 'proposed', 'model', ?, ?, ?)`,
        )
        .run(
          repo,
          id,
          rev,
          ruleHash(parsed.data as never),
          JSON.stringify(raw),
          shell,
          item.target,
          JSON.stringify(report?.rules.find((r) => r.id === id) ?? null),
          opts.workerId,
        );
      const reviewId = `review:${repo}:${id}@${rev}`;
      store.db
        .prepare(
          `INSERT OR REPLACE INTO recipe_work(id, repo, task, target, reasons, priority, status, attempts)
           VALUES (?, ?, 'review', ?, ?, 0, 'pending', 0)`,
        )
        .run(reviewId, repo, ruleTarget(id, rev), JSON.stringify({ drafted_by: opts.workerId, rule_id: id }));
      accepted.push({ rule_id: id, state: "proposed" });
    });
    const clean = rejected.length === 0;
    const status = clean ? "done" : failedNow ? "failed" : "claimed";
    const lastError = clean ? null : [...new Set(rejected.map((r) => r.gate))].sort().join(",");
    store.db
      .prepare(
        "UPDATE recipe_work SET status = ?, attempts = ?, last_error = ?, claimed_by = ?, claimed_at = ? WHERE id = ?",
      )
      .run(
        status,
        clean ? item.attempts : attempts,
        lastError,
        status === "claimed" ? opts.workerId : null,
        status === "claimed" ? new Date().toISOString() : null,
        workId,
      );
  });
  const status = rejected.length === 0 ? "done" : failedNow ? "failed" : "claimed";
  return { accepted, rejected, status };
}
