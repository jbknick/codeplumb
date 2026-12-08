import { recipeConventions } from "@codeplumb/core";
import { z } from "zod";
import { defineTool } from "../tool.js";

const clip = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);

export const conventionsTool = defineTool({
  name: "codeplumb_conventions",
  description:
    "Call this before adding an endpoint, a table or a data-access call: it lists the approved recipe rules that apply to a kind (route, endpoint, middleware, table, read, write) and a path, each with a real example site to copy the pattern from. " +
    "Returns {conventions: [{rule_id, kind, untrusted_workspace, sites, example: {path, line}, state: approved | stale}], conventions_total?, uncovered: [{probe, path, line}] (5 at most)}. " +
    "A stale rule still applies but may no longer fit the code (look at its example first); uncovered lists places that look like a pattern no rule covers. Unapproved, proposed and rejected rules never appear. " +
    "Read-only; the response holds rule ids, kinds, paths, lines and counts only: no snippets and no notes.",
  inputSchema: {
    kind: z
      .enum(["router", "mount", "route", "endpoint", "middleware", "table", "read", "write"])
      .optional()
      .describe("Only rules that make this kind of node"),
    path: z.string().min(1).max(500).optional().describe("Repo-relative path: only rules of its workspace"),
  },
  async run({ kind, path }, { store, paths }) {
    const r = await recipeConventions(store, paths, {
      ...(kind === undefined ? {} : { kind }),
      ...(path === undefined ? {} : { path }),
    });
    return {
      conventions: r.conventions.map(({ workspace, ...rest }) => ({
        ...rest,
        untrusted_workspace: clip(workspace, 60),
      })),
      ...(r.conventions_total === undefined ? {} : { conventions_total: r.conventions_total }),
      uncovered: r.uncovered,
    };
  },
});
