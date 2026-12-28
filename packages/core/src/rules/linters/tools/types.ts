/** What one linter adapter says: its flags, its exit codes and how to read its output. */

export interface LintResult {
  /** As the linter printed it: absolute, or relative to the directory it resolves paths from. */
  path: string;
  line: number;
  /** The linter's rule name. */
  rule: string;
  message: string;
  /** A second name of the same rule, where the linter has one. */
  alias?: string;
  /** The notebook cell `line` counts in. */
  cell?: number;
  /** The directory of the package that was linted when this was found, absolute. */
  packageDir?: string;
}

export interface ParsedOutput {
  results: LintResult[];
  /** What the linter could not check (a syntax error, a broken config), with the file where it names one. */
  errors: { path?: string; message: string }[];
  /** Files the linter says it ignored. */
  ignored?: string[];
  /** How many files the linter says it checked, where it counts them. */
  checked?: number;
}

export interface LintAdapter {
  /** File name extensions it lints. */
  extensions: readonly string[];
  /** Exit codes of a run that worked, with or without findings. */
  okCodes: readonly number[];
  /** `targets` are `./`-prefixed files, or package directories where `unit` is `package`. */
  args(targets: readonly string[]): string[];
  unit: "file" | "package";
  /** Prints the files of `targets` the linter would check, one per line, where it can say so. */
  listArgs?(targets: readonly string[]): string[];
  /** Lints stdin as though it were the file `name`; absent when the linter has no such mode. */
  stdinArgs?(name: string): string[];
  /** Throws `OutputError` on a shape it does not know. */
  parse(stdout: string): ParsedOutput;
  /** Whether a result is of the rule recorded as `recorded`. */
  matches(recorded: string, result: LintResult): boolean;
}

export class OutputError extends Error {
  constructor() {
    super("printed output of an unknown shape");
  }
}

export function json(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new OutputError();
  }
}

export function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new OutputError();
  return value as Record<string, unknown>;
}

export function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new OutputError();
  return value;
}

export function string(value: unknown): string {
  if (typeof value !== "string") throw new OutputError();
  return value;
}

export function number(value: unknown): number {
  if (typeof value !== "number") throw new OutputError();
  return value;
}

export const exact = (recorded: string, result: LintResult): boolean =>
  result.rule === recorded || result.alias === recorded;

export const JS_EXTENSIONS = ["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts"] as const;
