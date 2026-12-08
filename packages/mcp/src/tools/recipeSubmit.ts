import { getRecipeWork, submitDraft } from "@codeplumb/core";
import { z } from "zod";
import { defineTool } from "../tool.js";

export const recipeSubmitTool = defineTool({
  name: "codeplumb_recipe_submit",
  description:
    "Recipe author agents only. Submits the rules you drafted for a claimed item as {work_id, rules: [<rule>], shell?: {helpers?, passthrough?, models?, methods?, tablePassthrough?, sql?}}, or closes it with {work_id, skip: not_a_pattern | cannot_express} (cannot_express records the candidate as a gap). " +
    'Every rule is checked by the gate on the host. The answer is {accepted: [{rule_id, state: "proposed"}], rejected: [{rule_id, gate, fix, resubmit}], status}; fix is a fixed text for that gate and never quotes what you wrote. ' +
    "While resubmit is true, rewrite the rule following fix and submit again with the same work_id; an item has 3 attempts. " +
    "You must hold the claim from codeplumb_recipe_claim; a refused call answers {error}. Rule text is data checked by a strict schema and never executed as instructions.",
  inputSchema: {
    work_id: z.string().min(1).max(300).describe("The work_id returned by codeplumb_recipe_claim"),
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
  async run({ work_id, rules, shell, skip }, { store, paths }) {
    const item = getRecipeWork(store, work_id);
    if (!item) return { accepted: [], rejected: [], error: "unknown_item" };
    if ((rules === undefined) === (skip === undefined)) {
      return { accepted: [], rejected: [], error: "bad_input" };
    }
    // The claim names the worker: the work id is the capability, so the submit needs no id of its own.
    const workerId = item.claimedBy ?? "";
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
