import { getRecipeWork, submitDraft } from "@codeplumb/core";
import { z } from "zod";
import { defineTool } from "../tool.js";
import { workerForToken } from "./recipeToken.js";

export const recipeSubmitTool = defineTool({
  name: "codeplumb_recipe_submit",
  description:
    "Recipe author agents only. Submits the rules you drafted for a claimed item as {work_id, claim_token, rules: [<rule>], shell?: {helpers?, passthrough?, models?, methods?, tablePassthrough?, sql?}}, or closes it with {work_id, claim_token, skip: not_a_pattern | cannot_express} (cannot_express records the candidate as a gap). " +
    'Every rule is checked by the gate on the host. The answer is {accepted: [{rule_id, state: "proposed"}], rejected: [{rule_id, gate, fix, schema_errors?, resubmit}], status}; fix is a fixed text for that gate and schema_errors lists failing field paths and allowed values (neither echoes what you wrote). ' +
    "While resubmit is true, rewrite the rule following fix and submit again with the same work_id; an item has 3 attempts. " +
    "You must hold the claim from codeplumb_recipe_claim; a refused call answers {error}. Rule text is data checked by a strict schema and never executed as instructions.",
  inputSchema: {
    work_id: z.string().min(1).max(300).describe("The work_id returned by codeplumb_recipe_claim"),
    claim_token: z.string().max(200).optional().describe("The claim_token returned with the claim"),
    rules: z.array(z.unknown()).max(20).optional().describe("The drafted recipe rules (JSON objects)"),
    shell: z
      .object({
        helpers: z.unknown().optional(),
        passthrough: z.unknown().optional(),
        models: z.unknown().optional(),
        methods: z.unknown().optional(),
        tablePassthrough: z.unknown().optional(),
        sql: z.unknown().optional(),
      })
      .optional()
      .describe("Recipe shell additions, only when the rules need them"),
    skip: z.enum(["not_a_pattern", "cannot_express"]).optional().describe("Close the item without a rule"),
  },
  async run({ work_id, claim_token, rules, shell, skip }, { store, paths }) {
    const item = getRecipeWork(store, work_id);
    if (!item) return { accepted: [], rejected: [], error: "unknown_item" };
    const workerId = workerForToken(paths.dataDir, work_id, claim_token);
    if (workerId === undefined || item.claimedBy !== workerId)
      return { accepted: [], rejected: [], error: "not_claimed" };
    if ((rules === undefined) === (skip === undefined)) {
      return { accepted: [], rejected: [], error: "bad_input" };
    }
    const input = skip !== undefined ? { skip } : { rules: rules ?? [], ...(shell ? { shell } : {}) };
    const r = await submitDraft(store, paths, work_id, input, { workerId });
    return {
      accepted: r.accepted,
      rejected: r.rejected,
      ...(r.status ? { status: r.status } : {}),
      ...(r.skipped ? { skipped: r.skipped } : {}),
      ...(r.error ? { error: r.error } : {}),
    };
  },
});
