/** Oxlint 1.x, `--format json`. It has no stdin mode. */
import {
  array,
  JS_EXTENSIONS,
  json,
  type LintAdapter,
  number,
  object,
  type ParsedOutput,
  string,
} from "./types.js";

function parse(stdout: string): ParsedOutput {
  const out: ParsedOutput = { results: [], errors: [] };
  for (const d of array(object(json(stdout)).diagnostics).map(object)) {
    const path = string(d.filename);
    const message = string(d.message);
    // A rule's code is `scope(name)`; a syntax or configuration error has none.
    const code = d.code === undefined ? null : /^([^()]+)\(([^()]+)\)$/.exec(string(d.code));
    if (code === null) out.errors.push(`${path}: ${message}`);
    else {
      const span = object(object(array(d.labels)[0]).span);
      out.results.push({ path, line: number(span.line), rule: `${code[1]}/${code[2]}`, message });
    }
  }
  return out;
}

/** The names a config may give a rule of `scope`. */
function names(scope: string, name: string): string[] {
  const out = [`${scope}/${name}`];
  if (scope === "eslint") out.push(name);
  if (scope === "typescript-eslint") out.push(`typescript/${name}`, `@typescript-eslint/${name}`);
  if (scope.startsWith("eslint-plugin-")) out.push(`${scope.slice("eslint-plugin-".length)}/${name}`);
  return out;
}

export const oxlint: LintAdapter = {
  extensions: [...JS_EXTENSIONS, "vue", "svelte", "astro"],
  okCodes: [0, 1],
  unit: "file",
  args: (files) => ["--format", "json", "--no-error-on-unmatched-pattern", ...files],
  parse,
  matches: (recorded, result) => {
    const at = result.rule.indexOf("/");
    return names(result.rule.slice(0, at), result.rule.slice(at + 1)).includes(recorded);
  },
};
