/**
 * Prototype of a pre-search hook, for timing only: it reads a PreToolUse input, and when the pattern is one indexed
 * name it prints the definitions and callers as context. It is registered nowhere.
 */
import { readFileSync } from "node:fs";
import { openStore, resolvePaths, staleFiles } from "../../../packages/core/src/index.js";
import { IDENTIFIER } from "./calls.js";
import { graphAnswer, type Range } from "./graph.js";

const input = JSON.parse(readFileSync(0, "utf8")) as { cwd: string; tool_input?: { pattern?: string } };
const pattern = input.tool_input?.pattern;
if (pattern !== undefined && IDENTIFIER.test(pattern)) {
  const paths = resolvePaths(input.cwd, process.env);
  const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
  try {
    const stale = staleFiles(paths, store);
    const answer = graphAnswer(store, pattern);
    if (answer.definitions.length > 0) {
      const at = (r: Range): string => `${r.path}:${r.start}`;
      const context = [
        `defined: ${answer.definitions.map(at).join(", ")}`,
        `used by: ${[...answer.callers.map(at), ...answer.moduleCallers.map((f) => f.path)].join(", ")}`,
        stale.files.length > 0 ? `${stale.files.length} files changed since the index was built` : "",
      ].join("\n");
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: context.slice(0, 10_000) },
        }),
      );
    }
  } finally {
    store.close();
  }
}
