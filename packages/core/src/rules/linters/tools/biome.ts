/** Biome 2.4 and later 2.x, `--reporter=json`. It has no stdin mode that reports diagnostics. */
import {
  array,
  JS_EXTENSIONS,
  json,
  type LintAdapter,
  number,
  OutputError,
  object,
  type ParsedOutput,
  string,
} from "./types.js";

function parse(stdout: string): ParsedOutput {
  const out: ParsedOutput = { results: [], errors: [] };
  const report = object(json(stdout));
  const summary = object(report.summary);
  if (number(summary.diagnosticsNotPrinted) !== 0) throw new OutputError();
  out.checked = number(summary.changed) + number(summary.unchanged);
  for (const d of array(report.diagnostics).map(object)) {
    const category = d.category === undefined ? "" : string(d.category);
    const message = string(d.message);
    if (category.startsWith("lint/")) {
      const location = object(d.location);
      out.results.push({
        path: string(location.path),
        line: number(object(location.start).line),
        rule: category.slice("lint/".length),
        message,
      });
    } else if (d.severity === "error" || d.severity === "fatal") {
      const path = d.location === undefined ? "" : string(object(d.location).path);
      out.errors.push(path === "" ? { message } : { path, message });
    }
  }
  return out;
}

export const biome: LintAdapter = {
  extensions: [...JS_EXTENSIONS, "vue", "svelte", "astro", "json", "jsonc", "css", "graphql", "gql"],
  okCodes: [0, 1],
  unit: "file",
  args: (files) => [
    "lint",
    "--reporter=json",
    "--max-diagnostics=none",
    "--colors=off",
    "--files-ignore-unknown=true",
    "--no-errors-on-unmatched",
    ...files,
  ],
  parse,
  // `suspicious/noDebugger`, `lint/suspicious/noDebugger` and `noDebugger` all name one rule.
  matches: (recorded, result) =>
    [result.rule, `lint/${result.rule}`, result.rule.slice(result.rule.lastIndexOf("/") + 1)].includes(
      recorded,
    ),
};
