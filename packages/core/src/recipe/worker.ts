// Headless recipe worker (spec sections 10 and 16): `codeplumb recipe work --headless` drives work items through
// draft and review with `claude -p` (no tools, structured output). Author and reviewer are two separate processes
// with two separate worker ids, so a review is always independent. A worker problem (no binary, not signed in, crash,
// bad output) never throws: the claimed item goes back to the queue and the run stops.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CodePlumbConfig, TaskName } from "../config/index.js";
import { routeFor } from "../describe/route.js";
import { logUsage } from "../describe/usage.js";
import {
  isLoggedIn,
  parseCall,
  promptFile,
  resolveClaudeBinary,
  runChild,
  workerArgs,
  workerEnv,
} from "../describe/worker.js";
import type { CodePlumbPaths } from "../paths/index.js";
import type { Store } from "../store/index.js";
import { type DraftInput, type DraftRejected, submitDraft } from "./draft.js";
import {
  buildReviewSample,
  NOTE_MAX,
  REVIEW_DECISIONS,
  REVIEW_REASONS,
  submitReview,
} from "./review-gate.js";
import {
  buildWorkSheet,
  claimRecipeWork,
  MAX_DRAFT_ATTEMPTS,
  type RecipeRole,
  type RecipeWorkItem,
} from "./work.js";

export const RECIPE_WORKER_DEFAULT_LIMIT = 5;
const CHILD_TIMEOUT_MS = 180_000;
const AUTHOR_PROMPT = "recipe-author.md";
const REVIEWER_PROMPT = "recipe-reviewer.md";

/** `--json-schema` of the author call: the submit payload of `codeplumb_recipe_submit` (the host checks the rules). */
export const AUTHOR_JSON_SCHEMA = {
  type: "object",
  properties: {
    rules: { type: "array", maxItems: 3, items: { type: "object" } },
    shell: { type: "object" },
    skip: { type: "string", enum: ["not_a_pattern", "cannot_express"] },
  },
  additionalProperties: false,
} as const;

/** `--json-schema` of the reviewer call: the payload of `codeplumb_recipe_review`. */
export const REVIEWER_JSON_SCHEMA = {
  type: "object",
  properties: {
    verdicts: {
      type: "array",
      maxItems: 40,
      items: {
        type: "object",
        properties: { site_id: { type: "string" }, verdict: { type: "string" } },
        required: ["site_id", "verdict"],
        additionalProperties: false,
      },
    },
    decision: { type: "string", enum: [...REVIEW_DECISIONS] },
    reason: { type: "string", enum: [...REVIEW_REASONS] },
    note: { type: "string", maxLength: NOTE_MAX },
  },
  required: ["verdicts", "decision", "reason"],
  additionalProperties: false,
} as const;

export interface RecipeWorkerOptions {
  config: CodePlumbConfig;
  /** One role only; absent runs the authors first, then the reviewers. */
  role?: RecipeRole;
  /** Items per role (default 5). */
  limit?: number;
  env?: NodeJS.ProcessEnv;
  /** The gate's `minMatches`. */
  minMatches?: number;
}

export interface RecipeWorkerResult {
  /** `no_worker`: no binary or not signed in (nothing was claimed); `done`: the run ended (queue empty, limit or a worker problem). */
  outcome: "no_worker" | "done";
  /** Author items taken, rules accepted as `proposed`, rules the gate rejected, items closed by a skip. */
  drafted: number;
  accepted: number;
  rejected: number;
  skipped: number;
  /** Review items judged, and how they ended. */
  reviewed: number;
  approved: number;
  revised: number;
  rejectedRules: number;
  /** Calls that gave no usable answer (the item went back to the queue and the run stopped). */
  failedCalls: number;
  /** The worker ids of this run, one per role. */
  workers: { author?: string; reviewer?: string };
}

const emptyResult = (): RecipeWorkerResult => ({
  outcome: "done",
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

const workerId = (role: RecipeRole): string => `h-${role}-${randomUUID().slice(0, 8)}`;

/** stdin of the author call: the sheet as JSON under the header the system prompt names, plus fixed rejection hints. */
export function renderAuthorSheet(sheet: unknown, rejected: readonly DraftRejected[] = []): string {
  const lines = ["=== RECIPE WORK SHEET author ===", JSON.stringify(sheet, null, 1)];
  if (rejected.length > 0) {
    lines.push("", "=== PREVIOUS ATTEMPT REJECTED ===");
    for (const r of rejected) lines.push(`rule ${r.rule_id}: gate ${r.gate}: ${r.fix}`);
  }
  return `${lines.join("\n")}\n`;
}

export function renderReviewerSheet(sheet: unknown): string {
  return `=== RECIPE WORK SHEET reviewer ===\n${JSON.stringify(sheet, null, 1)}\n`;
}

/** The submit payload from the call's structured output, or undefined when it is neither rules nor a skip. */
export function parseAuthorPayload(out: Record<string, unknown> | undefined): DraftInput | undefined {
  if (!out) return undefined;
  if (out.skip === "not_a_pattern" || out.skip === "cannot_express") return { skip: out.skip };
  if (!Array.isArray(out.rules)) return undefined;
  return { rules: out.rules.slice(0, 20), ...(out.shell !== undefined ? { shell: out.shell } : {}) };
}

export interface ReviewerPayload {
  decision: (typeof REVIEW_DECISIONS)[number];
  reason: (typeof REVIEW_REASONS)[number];
  verdicts: { site: string; verdict: string }[];
  note?: string;
}

export function parseReviewerPayload(out: Record<string, unknown> | undefined): ReviewerPayload | undefined {
  if (!out || !Array.isArray(out.verdicts)) return undefined;
  const decision = REVIEW_DECISIONS.find((d) => d === out.decision);
  const reason = REVIEW_REASONS.find((r) => r === out.reason);
  if (!decision || !reason) return undefined;
  const verdicts: ReviewerPayload["verdicts"] = [];
  for (const v of out.verdicts.slice(0, 40)) {
    const r = v as { site_id?: unknown; verdict?: unknown } | null;
    if (typeof r?.site_id !== "string" || typeof r.verdict !== "string") return undefined;
    verdicts.push({ site: r.site_id, verdict: r.verdict });
  }
  return { decision, reason, verdicts, ...(typeof out.note === "string" ? { note: out.note } : {}) };
}

/** Puts a claimed item back in the queue (its attempt count is kept). */
function release(store: Store, item: RecipeWorkItem, worker: string): void {
  store.db
    .prepare(
      "UPDATE recipe_work SET status = 'pending', claimed_by = NULL, claimed_at = NULL WHERE id = ? AND status = 'claimed' AND claimed_by = ?",
    )
    .run(item.id, worker);
}

/**
 * Runs the headless recipe worker. Not signed in, or no binary: `outcome: "no_worker"` and nothing is claimed, so the
 * queue stays as it was. Otherwise up to `limit` author items (when the role allows), then up to `limit` review items.
 */
export async function runRecipeWorker(
  store: Store,
  paths: CodePlumbPaths,
  opts: RecipeWorkerOptions,
): Promise<RecipeWorkerResult> {
  const result = emptyResult();
  const limit = opts.limit ?? RECIPE_WORKER_DEFAULT_LIMIT;
  const baseEnv = opts.env ?? process.env;
  const env = workerEnv(baseEnv);
  const bin = resolveClaudeBinary(opts.config, baseEnv);
  const authorPrompt = promptFile(AUTHOR_PROMPT);
  const reviewerPrompt = promptFile(REVIEWER_PROMPT);
  let cwd: string | undefined;
  try {
    if (!fs.existsSync(authorPrompt) || !fs.existsSync(reviewerPrompt))
      return { ...result, outcome: "no_worker" };
    // The child never runs inside the target repo: a throwaway directory is its working directory.
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-recipe-worker-"));
    if (!(await isLoggedIn(store, bin, env, cwd, 10_000))) return { ...result, outcome: "no_worker" };
    const dir = cwd;

    /** One `claude -p` call; undefined when it gave no structured output. */
    const call = async (
      task: Extract<TaskName, "recipe.draft" | "recipe.review">,
      prompt: string,
      schema: unknown,
      input: string,
    ): Promise<Record<string, unknown> | undefined> => {
      const route = routeFor(task, opts.config);
      const run = await runChild(bin, workerArgs(route.model, route.effort, prompt, schema), input, {
        env,
        cwd: dir,
        timeoutMs: CHILD_TIMEOUT_MS,
      });
      const out =
        run.timedOut || run.spawnError ? { inputTokens: 0, outputTokens: 0 } : parseCall(run.stdout);
      try {
        logUsage(store, {
          task,
          model: route.model,
          effort: route.effort,
          functions: 1,
          ...(out.inputTokens > 0 || out.outputTokens > 0
            ? { inputTokens: out.inputTokens, outputTokens: out.outputTokens }
            : {}),
          source: "worker",
        });
      } catch {
        // usage logging is best effort
      }
      return out.structured;
    };

    let stop = false;
    if (opts.role !== "reviewer") {
      const author = workerId("author");
      result.workers.author = author;
      /** Items with no site: this worker has no tools to search with, so they stay queued for an agent that does. */
      const needSearch: RecipeWorkItem[] = [];
      const holder = `${author}-held`;
      try {
        for (let n = 0; n < limit && !stop; n++) {
          const item = claimRecipeWork(store, { workerId: author, role: "author" });
          if (!item) break;
          const sheet = buildWorkSheet(store, paths, item);
          if (sheet.task === "draft" && sheet.note !== undefined) {
            // Held under another id until the loop ends: the author's own claim would be handed out again.
            store.db.prepare("UPDATE recipe_work SET claimed_by = ? WHERE id = ?").run(holder, item.id);
            needSearch.push(item);
            n--;
            continue;
          }
          result.drafted++;
          let rejected: DraftRejected[] = [];
          for (let attempt = 0; attempt < MAX_DRAFT_ATTEMPTS; attempt++) {
            const payload = parseAuthorPayload(
              await call(
                "recipe.draft",
                authorPrompt,
                AUTHOR_JSON_SCHEMA,
                renderAuthorSheet(sheet, rejected),
              ),
            );
            if (!payload) {
              release(store, item, author);
              result.failedCalls++;
              stop = true;
              break;
            }
            const r = await submitDraft(store, paths, item.id, payload, {
              workerId: author,
              ...(opts.minMatches !== undefined ? { minMatches: opts.minMatches } : {}),
            });
            result.accepted += r.accepted.length;
            result.rejected += r.rejected.length;
            if (r.skipped) result.skipped++;
            if (r.error) {
              release(store, item, author);
              break;
            }
            if (r.status !== "claimed") break;
            rejected = r.rejected.filter((x) => x.resubmit);
          }
        }
      } finally {
        for (const item of needSearch) release(store, item, holder);
      }
    }
    if (opts.role !== "author" && !stop) {
      const reviewer = workerId("reviewer");
      result.workers.reviewer = reviewer;
      for (let n = 0; n < limit && !stop; n++) {
        const item = claimRecipeWork(store, { workerId: reviewer, role: "reviewer" });
        if (!item) break;
        const sample = await buildReviewSample(store, paths, item);
        const sheet = buildWorkSheet(store, paths, item, { sample });
        const payload = parseReviewerPayload(
          await call("recipe.review", reviewerPrompt, REVIEWER_JSON_SCHEMA, renderReviewerSheet(sheet)),
        );
        if (!payload) {
          release(store, item, reviewer);
          result.failedCalls++;
          break;
        }
        const r = await submitReview(store, paths, item.id, payload, {
          workerId: reviewer,
          independent: true,
          ...(opts.minMatches !== undefined ? { minMatches: opts.minMatches } : {}),
        });
        if ("error" in r) {
          release(store, item, reviewer);
          continue;
        }
        result.reviewed++;
        if (r.state === "approved") result.approved++;
        else if (r.state === "draft") result.revised++;
        else if (r.state === "rejected") result.rejectedRules++;
      }
    }
  } catch {
    // Anything unexpected: claimed items expire on their own and go back to the queue.
  } finally {
    if (cwd) fs.rmSync(cwd, { recursive: true, force: true });
  }
  return result;
}

/** The text form of a run: one line. */
export function recipeWorkerText(r: RecipeWorkerResult): string {
  if (r.outcome === "no_worker") return "no worker\n";
  const parts = [
    `drafted ${r.drafted} (${r.accepted} rules proposed, ${r.rejected} rejected by the gate, ${r.skipped} skipped)`,
    `reviewed ${r.reviewed} (${r.approved} approved, ${r.revised} sent back, ${r.rejectedRules} rejected)`,
  ];
  if (r.failedCalls > 0) parts.push(`${r.failedCalls} worker calls gave no answer`);
  return `${parts.join("; ")}\n`;
}
