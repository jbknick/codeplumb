import fs from "node:fs";
import path from "node:path";
import { baseReader, type CodePlumbConfig, detectSuppressions, type RuleChecks } from "@codeplumb/core";
import type { SuppressionFinding } from "./findings.js";

/**
 * The turn-end suppression check (spec section 14): returns a per-file lookup of the suppressions the file adds and
 * the rule file or test it weakens, compared with the base branch (not HEAD), so a rule file edited in the same turn
 * cannot hide them. The base is resolved once, on the first file. Empty when `checks.suppressions` is `off`; fails
 * open (a git or read error finds nothing).
 */
export function suppressionFindings(
  root: string,
  config: CodePlumbConfig,
  checks: RuleChecks,
): (rel: string) => SuppressionFinding[] {
  if (checks.suppressions === "off") return () => [];
  let reader: ReturnType<typeof baseReader> | undefined;
  return (rel) => {
    try {
      reader ??= baseReader(root, config.check?.base);
      if (reader.ref === undefined) return [];
      let head: string | undefined;
      try {
        head = fs.readFileSync(path.join(root, rel), "utf8");
      } catch {
        head = undefined;
      }
      return detectSuppressions(reader.read(rel), head, rel).map((h) => ({
        kind: "suppression",
        path: rel,
        line: h.line,
        what: h.what,
      }));
    } catch {
      return [];
    }
  };
}
