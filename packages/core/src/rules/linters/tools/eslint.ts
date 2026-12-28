/** ESLint 8, 9 and 10, `--format json`. */
import {
  array,
  exact,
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
  for (const file of array(json(stdout)).map(object)) {
    const path = string(file.filePath);
    for (const m of array(file.messages).map(object)) {
      const message = string(m.message);
      if (m.fatal === true) out.errors.push(`${path}: ${message}`);
      // A warning about the run (an ignored file) has no rule.
      else if (m.ruleId !== null)
        out.results.push({ path, line: number(m.line), rule: string(m.ruleId), message });
    }
  }
  return out;
}

export const eslint: LintAdapter = {
  extensions: [...JS_EXTENSIONS, "vue", "svelte", "astro"],
  okCodes: [0, 1],
  unit: "file",
  args: (files) => ["--format", "json", ...files],
  stdinArgs: (name) => ["--format", "json", "--stdin", "--stdin-filename", name],
  parse,
  matches: exact,
};

/** The arguments that print the configuration ESLint applies to `name`. */
export const printConfigArgs = (name: string): string[] => ["--print-config", name];

/** Whether the configuration printed by `--print-config` has `rule` on. `undefined` is printed for an ignored file. */
export function ruleEnabled(stdout: string, rule: string): boolean {
  if (stdout.trim() === "undefined") return false;
  const rules = object(object(json(stdout)).rules ?? {});
  if (!Object.hasOwn(rules, rule)) return false;
  const value = rules[rule];
  const severity = Array.isArray(value) ? value[0] : value;
  return severity !== 0 && severity !== "off";
}
