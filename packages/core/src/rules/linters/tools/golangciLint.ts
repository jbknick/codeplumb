/** golangci-lint 2.1 and later, `run --output.json.path stdout`. It lints packages and has no stdin mode. */
import { array, exact, json, type LintAdapter, number, object, type ParsedOutput, string } from "./types.js";

function parse(stdout: string): ParsedOutput {
  const out: ParsedOutput = { results: [], errors: [] };
  const report = object(json(stdout));
  const error = report.Report === undefined ? undefined : object(report.Report).Error;
  if (typeof error === "string" && error !== "") out.errors.push({ message: error });
  // Go writes `null` for a run with no issues.
  for (const issue of report.Issues === null ? [] : array(report.Issues).map(object)) {
    const linter = string(issue.FromLinter);
    const message = string(issue.Text);
    const pos = object(issue.Pos);
    const path = string(pos.Filename);
    if (linter === "typecheck") out.errors.push({ path, message });
    else out.results.push({ path, line: number(pos.Line), rule: linter, message });
  }
  return out;
}

export const golangciLint: LintAdapter = {
  extensions: ["go"],
  okCodes: [0, 1],
  unit: "package",
  // Every limit and filter a config may set is lifted, so that nothing recorded is hidden; nothing is rewritten.
  args: (packages) => [
    "run",
    "--output.json.path=stdout",
    "--output.text.path=stderr",
    "--show-stats=false",
    "--path-mode=abs",
    "--fix=false",
    "--new=false",
    "--new-from-rev=",
    "--new-from-patch=",
    "--new-from-merge-base=",
    "--max-issues-per-linter=0",
    "--max-same-issues=0",
    "--uniq-by-line=false",
    "--issues-exit-code=1",
    "--allow-parallel-runners",
    ...packages,
  ],
  parse,
  matches: exact,
};
