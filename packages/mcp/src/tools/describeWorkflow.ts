import { backlogCounts, isIndexed, modelRoutingSummary } from "@codeplumb/core";
import { z } from "zod";
import { defineTool } from "../tool.js";

/** Compound workflow tool: deterministic backlog check + harness model-routing instructions for agent-driven describing. */
export const describeWorkflowTool = defineTool({
  name: "codeplumb_describe_workflow",
  description:
    "Compound workflow entry point for describing indexed functions through the calling agent or harness (CodePlumb's CLI never spawns an LLM). " +
    "Returns the current description backlog counts, the recommended number of parallel describer subagents, and the exact model to select for the calling host " +
    "(Claude: haiku, Codex: luna, Gemini/Antigravity: helium, other harnesses: calling_model). " +
    "After calling this tool, start describer subagents on the recommended model (each with its own worker_id) calling codeplumb_claim_batch and codeplumb_submit_descriptions until the backlog is empty.",
  inputSchema: {
    host: z
      .string()
      .optional()
      .describe(
        "Optional calling harness name (claude, codex, gemini, antigravity, etc.); auto-detected from MCP client info when omitted",
      ),
  },
  run({ host }, { store, paths, clientName }) {
    const model_routing = modelRoutingSummary("fast", host ?? clientName);
    if (!isIndexed(store)) {
      return {
        indexed: false,
        data_dir: paths.dataDir,
        model_routing,
        next_steps:
          "Repository has no CodePlumb index yet. Run `codeplumb init` (or `/codeplumb:init`) first.",
      };
    }
    const backlog = backlogCounts(store);
    const pending = backlog.byStatus.pending;
    const recommended_workers = pending === 0 ? 0 : Math.min(4, Math.max(1, Math.ceil(pending / 40)));
    const modelLabel =
      model_routing.recommended_model === "calling_model"
        ? "the calling model"
        : model_routing.recommended_model;
    const next_steps =
      pending === 0
        ? "Description backlog is empty; no describer subagents needed."
        : `Start ${recommended_workers} describer subagent(s) on ${modelLabel} (each with a unique worker_id) looping on codeplumb_claim_batch and codeplumb_submit_descriptions until backlog_empty.`;
    return {
      indexed: true,
      data_dir: paths.dataDir,
      backlog,
      recommended_workers,
      model_routing,
      next_steps,
    };
  },
});
