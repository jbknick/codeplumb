import {
  detectCandidates,
  loadRecipe,
  loadRecipeLock,
  ruleHash,
  ruleStates,
  type Store,
  shellHash,
} from "@codeplumb/core";
import { defineTool } from "../tool.js";

/** At most this many drift entries are listed; `drift_total` counts all. */
export const DRIFT_MAX = 10;

type DriftReason = "rule_changed" | "shell_changed" | "not_in_lock";
const count = (store: Store, sql: string, ...args: string[]): number =>
  Number((store.db.prepare(sql).get(...args) as { n: number }).n);

export const recipeStatusTool = defineTool({
  name: "codeplumb_recipe_status",
  description:
    "Shows the state of the recipe: rule counts (approved, stale, proposed, rejected, unapproved), the work queue (draft, review, update items still open, and failed ones), the number of uncovered candidates, up to 10 rules whose approval has drifted (a fixed reason code and the sites they matched when approved) and how many approved rules are not promoted into the committed recipe yet. " +
    "Read-only; the response holds counts, rule ids and fixed codes only.",
  inputSchema: {},
  run(_args, { store, paths }) {
    const repo = store.repo();
    const recipe = loadRecipe(paths.root, { layer: "working" }, { requireApproval: false }).recipe;
    const lock = loadRecipeLock(paths.root, { layer: "working" }).lock;
    const states = recipe ? ruleStates(recipe, lock) : new Map<string, "approved" | "unapproved">();
    const shellOk = recipe !== null && lock !== null && lock.shell.hash === shellHash(recipe);
    let approved = 0;
    let stale = 0;
    let unapproved = 0;
    const drift: { rule_id: string; reason: DriftReason; sites: number }[] = [];
    for (const rule of recipe?.rules ?? []) {
      if (states.get(rule.id) === "approved") {
        approved++;
        continue;
      }
      const entry = lock?.rules[rule.id];
      if (entry === undefined) {
        unapproved++;
        continue;
      }
      stale++;
      const reason: DriftReason =
        !shellOk && entry.hash === ruleHash(rule) ? "shell_changed" : "rule_changed";
      drift.push({ rule_id: rule.id, reason, sites: entry.evidence.matches });
    }
    const latest =
      "SELECT COUNT(*) AS n FROM recipe_rules r WHERE repo = ? AND state = ? AND revision = (SELECT MAX(revision) FROM recipe_rules WHERE repo = r.repo AND rule_id = r.rule_id)";
    const open = (task: string): number =>
      count(
        store,
        "SELECT COUNT(*) AS n FROM recipe_work WHERE repo = ? AND task = ? AND status IN ('pending','claimed')",
        repo,
        task,
      );
    return {
      rules: {
        approved,
        stale,
        proposed: count(store, latest, repo, "proposed"),
        rejected: count(store, latest, repo, "rejected"),
        unapproved,
      },
      work: {
        draft: open("draft"),
        review: open("review"),
        update: open("update"),
        failed: count(
          store,
          "SELECT COUNT(*) AS n FROM recipe_work WHERE repo = ? AND status = 'failed'",
          repo,
        ),
      },
      candidates: detectCandidates(store, lock).length,
      drift: drift.slice(0, DRIFT_MAX),
      drift_total: drift.length,
      promoted_pending: count(
        store,
        "SELECT COUNT(*) AS n FROM recipe_rules WHERE repo = ? AND state = 'approved' AND promoted = 0",
        repo,
      ),
    };
  },
});
