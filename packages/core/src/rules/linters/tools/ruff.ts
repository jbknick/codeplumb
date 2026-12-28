/** Ruff 0.x, `check --output-format json`. */
import { array, exact, json, type LintAdapter, number, object, type ParsedOutput, string } from "./types.js";

/** Codes of what is not a rule: a syntax error and an unreadable file. */
const NOT_A_RULE = new Set(["invalid-syntax", "E902", "E999"]);

function parse(stdout: string): ParsedOutput {
  const out: ParsedOutput = { results: [], errors: [] };
  for (const d of array(json(stdout)).map(object)) {
    const path = string(d.filename);
    const message = string(d.message);
    if (d.code === null || NOT_A_RULE.has(string(d.code))) out.errors.push({ path, message });
    else {
      out.results.push({
        path,
        line: number(object(d.location).row),
        rule: string(d.code),
        message,
        ...(typeof d.name === "string" ? { alias: d.name } : {}),
        ...(typeof d.cell === "number" ? { cell: d.cell } : {}),
      });
    }
  }
  return out;
}

/** `--no-fix` and `--no-fix-only` override a config that would rewrite the files. */
const CHECK = [
  "check",
  "--output-format",
  "json",
  "--no-fix",
  "--no-fix-only",
  "--no-cache",
  "--force-exclude",
];

export const ruff: LintAdapter = {
  extensions: ["py", "pyi", "ipynb"],
  okCodes: [0, 1],
  unit: "file",
  args: (files) => [...CHECK, ...files],
  // Ruff drops an excluded file without a word.
  listArgs: (files) => ["check", "--show-files", "--force-exclude", ...files],
  stdinArgs: (name) => [...CHECK, "--stdin-filename", name, "-"],
  parse,
  matches: exact,
};
