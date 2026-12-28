/** Clippy of Rust 1.x, `cargo-clippy clippy --message-format=json`. It lints a package and has no stdin mode. */
import { dirname } from "node:path";
import {
  array,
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
  const failures: string[] = [];
  let success: unknown;
  for (const line of stdout.split("\n")) {
    if (line.trim() === "") continue;
    const entry = object(json(line));
    const reason = string(entry.reason);
    if (reason === "build-finished") success = entry.success;
    if (reason !== "compiler-message") continue;
    const m = object(entry.message);
    const message = string(m.message);
    const span = array(m.spans)
      .map(object)
      .find((s) => s.is_primary === true);
    if (m.level === "error") failures.push(message);
    if (m.code === null || span === undefined) continue;
    out.results.push({
      path: string(span.file_name),
      line: number(span.line_start),
      rule: string(object(m.code).code),
      message,
      ...(typeof entry.manifest_path === "string" ? { packageDir: dirname(entry.manifest_path) } : {}),
    });
  }
  // Without the last line the run did not end as cargo ends one.
  if (typeof success !== "boolean") throw new OutputError();
  // Lints are capped to warnings, so a failed build is code that did not compile.
  if (!success)
    out.errors.push({ message: `the build failed${failures[0] === undefined ? "" : `: ${failures[0]}`}` });
  return out;
}

export const clippy: LintAdapter = {
  extensions: ["rs"],
  okCodes: [0],
  unit: "package",
  // `--no-deps`: a path dependency is not linted for the package that uses it.
  args: () => [
    "clippy",
    "--offline",
    "--no-deps",
    "--all-targets",
    "--message-format=json",
    "--",
    "--cap-lints=warn",
  ],
  parse,
  matches: (recorded, result) => result.rule === recorded || result.rule === `clippy::${recorded}`,
};
