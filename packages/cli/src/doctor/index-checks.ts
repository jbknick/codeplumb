import { type CodePlumbPaths, readTimedOutRules } from "@codeplumb/core";
import { reindexCommand } from "../commands/shared.js";
import { type CheckResult, warn } from "./report.js";

/**
 * One WARN per recipe rule that the index still holds as skipped for lack of time, in any repo of the workspace.
 * Nothing when there is none, or there is no index yet.
 */
export function runIndexChecks(paths: CodePlumbPaths): CheckResult[] {
  const repos = paths.workspace.repos.map((r) => r.name);
  return readTimedOutRules(paths.dbPath, repos).map((t) =>
    warn(
      "index",
      "rules",
      `recipe rule ${t.rule}${repos.length > 1 ? ` of ${t.repo}` : ""} was skipped, out of time (${t.why}); its results may be incomplete.`,
      reindexCommand(t.layer),
    ),
  );
}
