import {
  getRecipeWork,
  NOTE_MAX,
  parseReasons,
  REVIEW_DECISIONS,
  REVIEW_REASONS,
  submitReview,
} from "@codeplumb/core";
import { z } from "zod";
import { defineTool } from "../tool.js";
import { sameContext, workerForToken } from "./recipeToken.js";

/** What follows a `revise` of a template rule. */
const TEMPLATE_REVISE_NEXT =
  "No author redrafts a template rule. A person decides: `codeplumb recipe status` lists it with the reasons, " +
  "`codeplumb recipe reject <rule-id>` drops it, and adding it (with its helpers) to .codeplumb/recipe.json then `codeplumb recipe adopt` keeps it.";

const verdicts = z
  .array(z.object({ site_id: z.string().min(1).max(300), verdict: z.string().min(1).max(40) }))
  .max(40);

export const recipeReviewTool = defineTool({
  name: "codeplumb_recipe_review",
  description:
    "Recipe reviewer agents only. Submits your judgment of a claimed review item as {work_id, claim_token, verdicts: [{site_id, verdict}], unmatched?: [{site_id, verdict}], decision, reason, note?}. " +
    "verdicts cover the sites of the claim: correct, wrong or unsure. unmatched covers the unmatched list: should_match, correctly_unmatched or unsure. A site you leave out counts as unsure. " +
    "decision is approve, revise or reject and reason one of the fixed codes (none when approving); it is a request: the host re-runs the gate and applies its own thresholds. note is at most 200 characters of plain text. " +
    "The answer is {rule_id, state: approved | proposed | rejected, why, next?} with a fixed why code, or {error}; next says what happens to a template rule sent back with revise. You must hold the claim, and the rule must not be one your own id drafted.",
  inputSchema: {
    work_id: z.string().min(1).max(300).describe("The work_id returned by codeplumb_recipe_claim"),
    claim_token: z.string().max(200).optional().describe("The claim_token returned with the claim"),
    verdicts: verdicts.describe("One verdict per site in sites"),
    unmatched: verdicts.optional().describe("One verdict per site in unmatched"),
    decision: z.enum(REVIEW_DECISIONS),
    reason: z.enum(REVIEW_REASONS),
    note: z.string().max(NOTE_MAX).optional().describe("Short plain-text note, at most 200 characters"),
  },
  async run({ work_id, claim_token, verdicts: v, unmatched, decision, reason, note }, { store, paths }) {
    const item = getRecipeWork(store, work_id);
    if (!item) return { error: "unknown_item" };
    const workerId = workerForToken(paths.dataDir, work_id, claim_token);
    if (workerId === undefined || item.claimedBy !== workerId) return { error: "not_claimed" };
    const drafter = parseReasons(JSON.stringify(item.reasons)).drafted_by;
    const r = await submitReview(
      store,
      paths,
      work_id,
      {
        decision,
        reason,
        verdicts: [...v, ...(unmatched ?? [])].map((x) => ({ site: x.site_id, verdict: x.verdict })),
        ...(note === undefined ? {} : { note }),
      },
      // Both ids minted by this server process means one context drafted and reviewed: recorded, not blocked (D5).
      {
        workerId,
        independent: !sameContext(paths.dataDir, workerId, typeof drafter === "string" ? drafter : undefined),
      },
    );
    if ("error" in r) return { error: r.error };
    // A sent-back rule (`draft`) stays proposed for the author's next round; the why code says so.
    switch (r.state) {
      case "approved":
        return { rule_id: r.rule_id, state: "approved", why: "approved" };
      case "rejected":
        return { rule_id: r.rule_id, state: "rejected", why: "rejected" };
      case "proposed":
        return {
          rule_id: r.rule_id,
          state: "proposed",
          why: r.why,
          ...(r.why === "revise" ? { next: TEMPLATE_REVISE_NEXT } : {}),
        };
      case "draft":
        return { rule_id: r.rule_id, state: "proposed", why: "revise" };
    }
  },
});
