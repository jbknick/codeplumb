import { detectAndSync, isIndexed, modelRoutingSummary, recipeStatus } from "@codeplumb/core";
import { z } from "zod";
import { defineTool } from "../tool.js";

/** Compound workflow tool: deterministic candidate detection + recipe queue status + harness model-routing instructions. */
export const recipeWorkflowTool = defineTool({
  name: "codeplumb_recipe_workflow",
  description:
    "Compound workflow entry point for drafting and reviewing recipe rules through the calling agent or harness (CodePlumb's CLI never spawns an LLM). " +
    "Deterministically detects uncovered framework candidates, syncs the recipe work queue, and returns the queue counts plus the exact model to select for the calling host " +
    "(Claude: haiku, Codex: luna, Gemini/Antigravity: helium, other harnesses: calling_model). " +
    "After calling this tool, run recipe-author and recipe-reviewer subagents (or loop on codeplumb_recipe_claim / codeplumb_recipe_submit / codeplumb_recipe_review) on the recommended model, then run `codeplumb recipe promote`.",
  inputSchema: {
    host: z
      .string()
      .optional()
      .describe(
        "Optional calling harness name (claude, codex, gemini, antigravity, etc.); auto-detected from MCP client info when omitted",
      ),
    detect: z
      .boolean()
      .default(true)
      .describe(
        "Run deterministic candidate detection and sync the work queue before reporting status (default true)",
      ),
  },
  run({ host, detect }, { store, paths, clientName }) {
    const model_routing = modelRoutingSummary("fast", host ?? clientName);
    const hasIndex = isIndexed(store) || store.db.prepare("SELECT 1 FROM files LIMIT 1").get() !== undefined;
    if (!hasIndex) {
      return {
        indexed: false,
        data_dir: paths.dataDir,
        model_routing,
        next_steps:
          "Repository has no CodePlumb index yet. Run `codeplumb init` (or `/codeplumb:init`) first.",
      };
    }
    const detected = detect ? detectAndSync(store, paths) : undefined;
    const status = recipeStatus(paths);
    const openWork = status.work.pending + status.work.claimed;
    const modelLabel =
      model_routing.recommended_model === "calling_model"
        ? "the calling model"
        : model_routing.recommended_model;
    const next_steps =
      openWork === 0 && status.promoted_pending === 0
        ? "Recipe queue is empty and no approved rules are waiting for promotion."
        : openWork === 0
          ? "No open recipe work items. Run `codeplumb recipe promote --dry-run` then `codeplumb recipe promote` to write approved rules."
          : `Run recipe-author and recipe-reviewer subagents on ${modelLabel} (separate worker_ids) calling codeplumb_recipe_claim, codeplumb_recipe_submit and codeplumb_recipe_review until queue_empty, then run \`codeplumb recipe promote\`.`;
    return {
      indexed: true,
      data_dir: paths.dataDir,
      ...(detected === undefined
        ? {}
        : {
            detected: {
              candidates: detected.candidates.length,
              added: detected.added,
            },
          }),
      rules: status.rules,
      work: status.work,
      candidates: status.candidates,
      promoted_pending: status.promoted_pending,
      model_routing,
      next_steps,
    };
  },
});
