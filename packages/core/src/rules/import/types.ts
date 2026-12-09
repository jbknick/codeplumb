import type { RuleChecks, RuleGroup } from "../schema.js";

/** What one importer reads from one config file. Groups are final: `source: "imported:<id>"`, `approved: true`. */
export interface ImportResult {
  groups: RuleGroup[];
  warnings: string[];
  /** `checks.*` levels the config asks for (a `circular` rule sets `cycles: "warn"`). */
  checks?: Partial<RuleChecks>;
}

/**
 * A reader for the boundary rules of one other tool. To add one, write a file in this folder that exports a
 * `RuleImporter` and add it to `IMPORTERS` in `index.ts`. An importer never runs the config: JSON is parsed, JS is
 * read with `exportedLiteral`, and anything it cannot read becomes a warning, not an exception.
 */
export interface RuleImporter {
  /** The `--from` value and the `<tool>` of `imported:<tool>` (`[a-z0-9][a-z0-9._-]{0,49}`). */
  id: string;
  /** Repo-relative posix paths of this tool's config files under `root`, sorted. Empty when it is not used. */
  detect(root: string): string[];
  /** Reads one detected file (repo-relative) into groups. Never throws. */
  import(file: string, root: string): ImportResult;
}
