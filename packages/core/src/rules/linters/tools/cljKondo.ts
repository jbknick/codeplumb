/** clj-kondo, calendar releases from 2023, `--config '{:output {:format :json}}'`. */
import { array, exact, json, type LintAdapter, number, object, type ParsedOutput, string } from "./types.js";

function parse(stdout: string): ParsedOutput {
  const out: ParsedOutput = { results: [], errors: [] };
  const report = object(json(stdout));
  out.checked = number(object(report.summary).files);
  for (const f of array(report.findings).map(object)) {
    const path = string(f.filename);
    const message = string(f.message);
    const type = string(f.type);
    if (type === "syntax" || type === "file") out.errors.push({ path, message });
    else out.results.push({ path, line: number(f.row), rule: type, message });
  }
  return out;
}

/** `--cache false`: nothing is written into the repository. */
const FLAGS = ["--config", "{:output {:format :json}}", "--cache", "false"];

export const cljKondo: LintAdapter = {
  extensions: ["clj", "cljs", "cljc", "bb", "edn"],
  okCodes: [0, 2, 3],
  unit: "file",
  args: (files) => ["--lint", ...files, ...FLAGS],
  stdinArgs: (name) => ["--lint", "-", "--filename", name, ...FLAGS],
  parse,
  matches: exact,
};
