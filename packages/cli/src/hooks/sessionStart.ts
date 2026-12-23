import fs from "node:fs";
import { type CodePlumbPaths, heal, isIndexed, loadConfig, openStore } from "@codeplumb/core";

export const INIT_REMINDER = "CodePlumb: run /codeplumb:init to index this repo";

/**
 * SessionStart (spec section 14): heal, then one plain line, only when the index is missing or the backlog
 * has reached `backlogReminderThreshold`. Claude Code adds plain stdout of this event to the context. It creates no
 * data dir: a repository without an index here is only reminded to run `/codeplumb:init` (#147), and a store that a
 * lookup or the MCP lazy refresh created without a backlog counts as missing too.
 *
 * A store built by another version of CodePlumb (a different `schema_version`) is left alone: hooks never reset or
 * rebuild it, so `openStore` throws `StaleStoreError`; `runHook` logs it and prints the reminder to run
 * `/codeplumb:init`. The next non-hook command rebuilds the store.
 */
export async function sessionStart(paths: CodePlumbPaths): Promise<string | undefined> {
  if (!fs.existsSync(paths.dbPath)) return INIT_REMINDER;
  await heal(paths);
  const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
  let n: number;
  let recipe = 0;
  try {
    if (!isIndexed(store)) return INIT_REMINDER;
    n = (
      store.db.prepare("SELECT COUNT(*) AS n FROM backlog WHERE status != 'failed'").get() as { n: number }
    ).n;
    // An explore item with no probe site is only an offer to look: most libraries have nothing to find, so it is no reminder.
    recipe = (
      store.db
        .prepare(
          `SELECT COUNT(*) AS n FROM recipe_work WHERE repo = ? AND status IN ('pending','claimed')
             AND NOT (target LIKE 'explore:%' AND json_valid(reasons) AND json_extract(reasons, '$.sites') IS 0)`,
        )
        .get(store.repo()) as { n: number }
    ).n;
  } finally {
    store.close();
  }
  const threshold = loadConfig(paths).backlogReminderThreshold;
  const described = n >= threshold;
  const items = `${recipe} recipe items await review`;
  if (described && recipe > 0) {
    return `CodePlumb: ${n} functions await descriptions and ${items}, run /codeplumb:sync when convenient`;
  }
  if (described) return `CodePlumb: ${n} functions await descriptions — run /codeplumb:sync when convenient`;
  return recipe > 0 ? `CodePlumb: ${items}, run /codeplumb:sync when convenient` : undefined;
}
