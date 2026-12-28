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
  const report = object(json(stdout));
  out.checked = number(report.number_of_files);
  for (const d of array(report.diagnostics).map(object)) {
    const path = string(d.filename);
    const message = string(d.message);
    // A rule's code is `scope(name)`; a syntax or configuration error has none.
    const code = d.code === undefined ? null : /^([^()]+)\(([^()]+)\)$/.exec(string(d.code));
    if (code === null) out.errors.push({ path, message });
    else {
      const span = object(object(array(d.labels)[0]).span);
      out.results.push({ path, line: number(span.line), rule: `${code[1]}/${code[2]}`, message });
    }
  }
  return out;
}

/** Other names of a plugin, as Oxlint's `LintPlugins` and `unalias_plugin_name` take them. */
const PLUGIN_ALIASES: Record<string, string> = {
  "typescript-eslint": "typescript",
  "@typescript-eslint": "typescript",
  "react-hooks": "react",
  nextjs: "next",
  "@next": "next",
  "@next/next": "next",
  deepscan: "oxc",
  "import-x": "import",
  "jsx-a11y-x": "jsx-a11y",
};

/**
 * `TYPESCRIPT_COMPATIBLE_ESLINT_RULES` of Oxlint (`utils/mod.rs`): for these, `typescript/<name>` runs the core rule
 * and prints `eslint(<name>)` (`transform_rule_and_plugin_name`).
 */
const TYPESCRIPT_RUNS_CORE = new Set([
  "class-methods-use-this",
  "default-param-last",
  "init-declarations",
  "max-params",
  "no-array-constructor",
  "no-dupe-class-members",
  "no-empty-function",
  "no-invalid-this",
  "no-loop-func",
  "no-loss-of-precision",
  "no-magic-numbers",
  "no-redeclare",
  "no-restricted-imports",
  "no-shadow",
  "no-unused-expressions",
  "no-unused-private-class-members",
  "no-unused-vars",
  "no-use-before-define",
  "no-useless-constructor",
]);

/** One name for a plugin, from any a config or a diagnostic may use. */
function pluginName(plugin: string): string {
  // `eslint-plugin-x`, `@s/eslint-plugin-x` and `@s/eslint-plugin` are `x`, `@s/x` and `@s`.
  const short = plugin
    .replace(/(^|\/)(?:eslint|oxlint)-plugin-/, "$1")
    .replace(/\/(?:eslint|oxlint)-plugin$/, "")
    .replaceAll("_", "-");
  return PLUGIN_ALIASES[short] ?? short;
}

/** `plugin/name` with one name for the plugin; a bare name is an `eslint` rule. */
function ruleName(rule: string): string {
  const at = rule.lastIndexOf("/");
  if (at < 0) return `eslint/${rule}`;
  const plugin = pluginName(rule.slice(0, at));
  const name = rule.slice(at + 1);
  return `${plugin === "typescript" && TYPESCRIPT_RUNS_CORE.has(name) ? "eslint" : plugin}/${name}`;
}

export const oxlint: LintAdapter = {
  extensions: [...JS_EXTENSIONS, "vue", "svelte", "astro"],
  okCodes: [0, 1],
  unit: "file",
  args: (files) => ["--format", "json", "--no-error-on-unmatched-pattern", ...files],
  parse,
  matches: (recorded, result) => ruleName(recorded) === ruleName(result.rule),
};
