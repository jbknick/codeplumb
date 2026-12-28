/**
 * Runs the linters of a repository for the lint rules of `rules.json` (spec section 14, "Lint rules"). A linter and
 * its config are code of the repository: nothing is started without the user's stored yes (`consent.ts`).
 */
import fs from "node:fs";
import path from "node:path";
import { plainText } from "../../origin/render.js";
import { cleanUntrustedText } from "../../text/untrusted.js";
import { ruleAppliesTo } from "../forbid.js";
import type { LintRule, LintTool } from "../schema.js";
import { hasLintConsent } from "./consent.js";
import { type ExecResult, execLinter } from "./exec.js";
import { type LinterInventory, linterInventory } from "./inventory.js";
import { printConfigArgs, ruleEnabled } from "./tools/eslint.js";
import { LINT_ADAPTERS } from "./tools/index.js";
import { type LintAdapter, OutputError, type ParsedOutput } from "./tools/types.js";

export interface LintFinding {
  /** Repo-relative. */
  path: string;
  line: number;
  /** The id of the recorded rule. */
  id: string;
  tool: LintTool;
  rule: string;
  /** The recorded rule's message. */
  message: string;
  /** What the linter printed: untrusted text. */
  untrusted_linter_message: string;
}

export interface LintProblem {
  tool: LintTool;
  message: string;
}

export interface LintOptions {
  /** Where `PATH` and `HOME` are read from, and what the linters get; `process.env` when absent. */
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxBytes?: number;
}

/** One start of one linter. */
export interface LintJob {
  tool: LintTool;
  /** The installed executable, absolute. */
  binary: string;
  /** Absolute. */
  cwd: string;
  /** What the linter's relative paths start from. */
  base: string;
  /** Repo-relative files whose results are kept. */
  files: string[];
}

export interface LintPlan {
  jobs: LintJob[];
  problems: LintProblem[];
}

const posix = (p: string): string => p.split(path.sep).join("/");
const parentOf = (rel: string): string => (rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "");
/** A file argument that can never be read as an option. */
const dotted = (rel: string): string => (rel === "" ? "." : `./${rel}`);
const clean = (text: string): string => cleanUntrustedText(plainText(text), 300).replace(/\s+/g, " ");

/** `rel` and each directory above it, up to the root (""). */
function upward(rel: string): string[] {
  const out = [rel];
  for (let dir = rel; dir !== ""; ) {
    dir = parentOf(dir);
    out.push(dir);
  }
  return out;
}

/** `file` relative to the root when it is a regular file inside it, links followed; else undefined. */
function repoFile(realRoot: string, file: string): string | undefined {
  try {
    const real = fs.realpathSync.native(path.resolve(realRoot, file));
    const rel = path.relative(realRoot, real);
    if (rel.startsWith(`..${path.sep}`) || rel === ".." || path.isAbsolute(rel)) return undefined;
    return fs.statSync(real).isFile() ? posix(rel) : undefined;
  } catch {
    return undefined;
  }
}

function isDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** The directory of the nearest config of the tool at or above `dir`, else the root (""). */
function configDir(configs: readonly string[], dir: string): string {
  // clj-kondo's config sits in a directory of its own.
  const dirs = new Set(configs.map((c) => parentOf(c).replace(/(?:^|\/)\.clj-kondo$/, "")));
  return upward(dir).find((d) => dirs.has(d)) ?? "";
}

function manifestDir(realRoot: string, dir: string, name: string): string | undefined {
  return upward(dir).find((d) => fs.existsSync(path.join(realRoot, d, name)));
}

/** Where cargo's relative paths start: the nearest manifest at or above the package that names a workspace. */
function cargoWorkspaceDir(realRoot: string, pkg: string): string {
  return (
    upward(pkg).find((d) => {
      try {
        return /^\s*\[workspace[\].]/m.test(fs.readFileSync(path.join(realRoot, d, "Cargo.toml"), "utf8"));
      } catch {
        return false;
      }
    }) ?? pkg
  );
}

function entryOf(inventory: LinterInventory, tool: LintTool) {
  return inventory.linters.find((l) => l.tool === tool && l.binary !== undefined);
}

function missing(tool: LintTool): LintProblem {
  return { tool, message: `${tool} is not installed` };
}

/** Which linters would run on which of `files` for `rules`. Starts nothing. */
export function planLint(
  root: string,
  rules: readonly LintRule[],
  files: readonly string[],
  options: LintOptions = {},
): LintPlan {
  const plan: LintPlan = { jobs: [], problems: [] };
  if (rules.length === 0) return plan;
  const realRoot = fs.realpathSync.native(root);
  const present = [...new Set(files.flatMap((f) => repoFile(realRoot, f) ?? []))].sort();
  const inventory = linterInventory(realRoot, { env: options.env ?? process.env });
  for (const tool of [...new Set(rules.map((r) => r.tool))].sort()) {
    const adapter = LINT_ADAPTERS[tool];
    const mine = rules.filter((r) => r.tool === tool);
    const targets = present.filter(
      (f) =>
        adapter.extensions.includes(path.extname(f).slice(1).toLowerCase()) &&
        mine.some((r) => ruleAppliesTo(r, f)),
    );
    if (targets.length === 0) continue;
    const entry = entryOf(inventory, tool);
    if (entry?.binary === undefined) {
      plan.problems.push(missing(tool));
      continue;
    }
    const binary = path.resolve(realRoot, entry.binary);
    const jobs = new Map<string, LintJob>();
    for (const file of targets) {
      let cwd = configDir(entry.config, parentOf(file));
      let base = cwd;
      if (tool === "clippy") {
        const pkg = manifestDir(realRoot, parentOf(file), "Cargo.toml");
        if (pkg === undefined) {
          plan.problems.push({ tool, message: `${clean(file)} is in no Cargo package` });
          continue;
        }
        cwd = pkg;
        base = cargoWorkspaceDir(realRoot, pkg);
      } else if (tool === "golangci-lint") {
        // A module is what Go lints in; the config is found from there upward.
        const module = manifestDir(realRoot, parentOf(file), "go.mod");
        if (module !== undefined && module.length > cwd.length) cwd = module;
        base = cwd;
      }
      const job = jobs.get(cwd) ?? {
        tool,
        binary,
        cwd: path.join(realRoot, cwd),
        base: path.join(realRoot, base),
        files: [],
      };
      job.files.push(file);
      jobs.set(cwd, job);
    }
    plan.jobs.push(...jobs.values());
  }
  return plan;
}

/** The output of one start as results and errors, or why there is none. */
function read(adapter: LintAdapter, result: ExecResult): ParsedOutput | string {
  if ("failed" in result) return result.failed;
  const exit = `exit code ${result.code}${result.stderr.trim() === "" ? "" : `: ${result.stderr.trim()}`}`;
  try {
    const parsed = adapter.parse(result.stdout);
    // An exit code of a failed run is never clean, whatever was printed.
    if (!adapter.okCodes.includes(result.code) && parsed.errors.length === 0) return exit;
    return parsed;
  } catch (e) {
    if (!(e instanceof OutputError)) throw e;
    // What the linter wrote to stderr says more than the shape of what it did not print.
    return adapter.okCodes.includes(result.code) && result.stderr.trim() === "" ? e.message : exit;
  }
}

function targetsOf(realRoot: string, job: LintJob, adapter: LintAdapter): string[] {
  const rel = job.files.map((f) => posix(path.relative(job.cwd, path.join(realRoot, f))));
  return [...new Set(rel.map((f) => dotted(adapter.unit === "package" ? parentOf(f) : f)))];
}

export type LintRun =
  /** The user has not allowed it on this machine: nothing was started. */
  { status: "no_consent" } | { status: "ran"; findings: LintFinding[]; problems: LintProblem[] };

/** Lints `files` (repo-relative) and keeps what is of a recorded rule on a path that rule covers. */
export async function runLint(
  root: string,
  rules: readonly LintRule[],
  files: readonly string[],
  options: LintOptions = {},
): Promise<LintRun> {
  const env = options.env ?? process.env;
  const plan = planLint(root, rules, files, options);
  if (plan.jobs.length > 0 && !hasLintConsent(root, env)) return { status: "no_consent" };
  const findings = new Map<string, LintFinding>();
  const problems = [...plan.problems];
  const realRoot = fs.realpathSync.native(root);
  for (const job of plan.jobs) {
    const adapter = LINT_ADAPTERS[job.tool];
    const result = await execLinter(job.binary, adapter.args(targetsOf(realRoot, job, adapter)), {
      ...options,
      env,
      cwd: job.cwd,
    });
    const parsed = read(adapter, result);
    if (typeof parsed === "string") {
      problems.push({ tool: job.tool, message: clean(parsed) });
      continue;
    }
    for (const error of parsed.errors) problems.push({ tool: job.tool, message: clean(error) });
    const wanted = new Set(job.files);
    for (const found of parsed.results) {
      const file = repoFile(realRoot, path.resolve(job.base, found.path));
      if (file === undefined || !wanted.has(file)) continue;
      for (const r of rules) {
        if (r.tool !== job.tool || !ruleAppliesTo(r, file) || !adapter.matches(r.rule, found)) continue;
        // Test and library builds report one line twice.
        findings.set(JSON.stringify([file, found.line, r.id, found.message]), {
          path: file,
          line: found.line,
          id: r.id,
          tool: job.tool,
          rule: r.rule,
          message: r.message,
          untrusted_linter_message: clean(found.message),
        });
      }
    }
  }
  const sorted = [...findings.values()].sort(
    (a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.id.localeCompare(b.id),
  );
  return { status: "ran", findings: sorted, problems };
}

/** Why there is no verdict: the tool or the rule cannot be checked, or the check did not run. */
export interface LintUnchecked {
  status: "unsupported" | "cannot_run";
  reason: string;
}

export type LintVerification =
  | { status: "verified" }
  /** `not_enabled`: the config has the rule off. `failed`: the examples do not behave as recorded. */
  | { status: "not_enabled" | "failed"; reason: string }
  | LintUnchecked
  | { status: "no_consent" };

export type LintVerifyPlan = LintUnchecked | { status: "ready"; binary: string; cwd: string; name: string };

/** What verifying `rule` would start. Starts nothing. */
export function planVerify(root: string, rule: LintRule, options: LintOptions = {}): LintVerifyPlan {
  const { tool, examples } = rule;
  if (LINT_ADAPTERS[tool].stdinArgs === undefined)
    return { status: "unsupported", reason: `${tool} has no stdin mode that reports findings` };
  if (examples === undefined) return { status: "unsupported", reason: "the rule records no examples" };
  const realRoot = fs.realpathSync.native(root);
  const file = posix(path.normalize(examples.path));
  if (!LINT_ADAPTERS[tool].extensions.includes(path.extname(file).slice(1).toLowerCase()))
    return { status: "unsupported", reason: `${tool} does not lint ${clean(file)}` };
  const entry = entryOf(linterInventory(realRoot, { env: options.env ?? process.env }), tool);
  if (entry?.binary === undefined) return { status: "cannot_run", reason: missing(tool).message };
  let cwd = configDir(entry.config, parentOf(file));
  // The example's directory need not exist.
  cwd = upward(cwd).find((d) => isDirectory(path.join(realRoot, d))) ?? "";
  return {
    status: "ready",
    binary: path.resolve(realRoot, entry.binary),
    cwd: path.join(realRoot, cwd),
    name: dotted(posix(path.relative(path.join(realRoot, cwd), path.join(realRoot, file)))),
  };
}

/** Checks the recorded examples of a rule, written or only proposed: `bad` must report it and `good` must not. */
export async function verifyLintRule(
  root: string,
  rule: LintRule,
  options: LintOptions = {},
): Promise<LintVerification> {
  const env = options.env ?? process.env;
  const plan = planVerify(root, rule, options);
  if (plan.status !== "ready") return plan;
  if (!hasLintConsent(root, env)) return { status: "no_consent" };
  const adapter = LINT_ADAPTERS[rule.tool];
  const examples = rule.examples as NonNullable<LintRule["examples"]>;
  const exec = (args: string[], input?: string): Promise<ExecResult> =>
    execLinter(plan.binary, args, {
      ...options,
      env,
      cwd: plan.cwd,
      ...(input === undefined ? {} : { input }),
    });
  const cannot = (why: string): LintVerification => ({ status: "cannot_run", reason: clean(why) });

  if (rule.tool === "eslint") {
    const printed = await exec(printConfigArgs(plan.name));
    if ("failed" in printed) return cannot(printed.failed);
    if (printed.code !== 0) return cannot(`exit code ${printed.code}: ${printed.stderr}`);
    try {
      if (!ruleEnabled(printed.stdout, rule.rule))
        return { status: "not_enabled", reason: `the config of ${clean(examples.path)} has the rule off` };
    } catch (e) {
      if (!(e instanceof OutputError)) throw e;
      return cannot(e.message);
    }
  }
  for (const [name, code, expected] of [
    ["bad", examples.bad, true],
    ["good", examples.good, false],
  ] as const) {
    const parsed = read(adapter, await exec((adapter.stdinArgs as (n: string) => string[])(plan.name), code));
    if (typeof parsed === "string") return cannot(parsed);
    if (parsed.errors[0] !== undefined) return cannot(`the ${name} example: ${parsed.errors[0]}`);
    if (parsed.results.some((r) => adapter.matches(rule.rule, r)) !== expected)
      return {
        status: "failed",
        reason: `the ${name} example ${expected ? "does not report" : "reports"} the rule`,
      };
  }
  return { status: "verified" };
}
