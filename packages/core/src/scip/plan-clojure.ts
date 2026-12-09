import type { PlanContext, Shard } from "./run.js";

/**
 * The one shard of the Clojure indexer: `clojure-lsp scip --output <out>`, with the repo root as cwd (spec section 11).
 * NOTE: these flags could not be confirmed against the clojure-lsp docs (https://clojure-lsp.io/ and its CHANGELOG
 * do not mention a `scip` command when checked), so this is the brief's invocation. If a clojure-lsp release names
 * the command or flag differently, change it here only; a binary that rejects it ends as a `failed` run, and the
 * language keeps its inferred edges.
 */
export function planClojure(c: PlanContext): Shard[] {
  return [{ id: "main", cwd: c.root, args: ["scip", "--output", c.out("main")], files: c.files.length }];
}
