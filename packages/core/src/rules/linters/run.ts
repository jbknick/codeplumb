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
import { FLAT_EXTENSIONS, printConfigArgs, ruleEnabled } from "./tools/eslint.js";
import { LINT_ADAPTERS } from "./tools/index.js";
import { type LintAdapter, type LintResult, OutputError, type ParsedOutput } from "./tools/types.js";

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
  /** The notebook cell `line` counts in. */
  cell?: number;
}

export interface LintProblem {
  tool: LintTool;
  /** CodePlumb's words. */
  message: string;
  /** What the linter printed about it: untrusted text. */
  untrusted_linter_output?: string;
}

export interface LintOptions {
  /** Where `PATH` and `HOME` are read from, and what the linters get; `process.env` when absent. */
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxBytes?: number;
  /** The inventory of the repository, when the caller has it already. */
  inventory?: LinterInventory;
  /** Epoch ms after which no linter is started, and at which a running one ends. */
  deadline?: number;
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
  /** Files among those asked for that a rule covers. */
  covered: string[];
  /** Covered files a tool should have linted and will not. */
  dropped: string[];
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

/** The directory a config file is for; clj-kondo's sits in a directory of its own. */
const configHome = (config: string): string => parentOf(config).replace(/(?:^|\/)\.clj-kondo$/, "");

/** The directory of the nearest config of the tool at or above `dir`, else the root (""). */
function configDir(configs: readonly string[], dir: string): string {
  const dirs = new Set(configs.map(configHome));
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
  const plan: LintPlan = { jobs: [], problems: [], covered: [], dropped: [] };
  if (rules.length === 0) return plan;
  const realRoot = fs.realpathSync.native(root);
  const present = [...new Set(files.flatMap((f) => repoFile(realRoot, f) ?? []))].sort();
  plan.covered = present.filter((f) => rules.some((r) => ruleAppliesTo(r, f)));
  const inventory = options.inventory ?? linterInventory(realRoot, { env: options.env ?? process.env });
  for (const tool of [...new Set(rules.map((r) => r.tool))].sort()) {
    const adapter = LINT_ADAPTERS[tool];
    const mine = rules.filter((r) => r.tool === tool);
    const entry = entryOf(inventory, tool);
    const flat = tool === "eslint" && entry?.config.some((c) => /(?:^|\/)eslint\.config\./.test(c));
    const extensions: readonly string[] = flat
      ? [...adapter.extensions, ...FLAT_EXTENSIONS]
      : adapter.extensions;
    const targets = present.filter(
      (f) =>
        extensions.includes(path.extname(f).slice(1).toLowerCase()) && mine.some((r) => ruleAppliesTo(r, f)),
    );
    if (targets.length === 0) continue;
    if (entry?.binary === undefined) {
      plan.problems.push(missing(tool));
      plan.dropped.push(...targets);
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
          plan.dropped.push(file);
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

/** Why a start gave no results. */
interface Failure {
  message: string;
  untrusted_linter_output?: string;
}

const linterOutput = (text: string): Pick<Failure, "untrusted_linter_output"> =>
  text.trim() === "" ? {} : { untrusted_linter_output: clean(text) };

const exitFailure = (result: { code: number; stderr: string }): Failure => ({
  message: `exit code ${result.code}`,
  ...linterOutput(result.stderr),
});

/** The output of one start as results and errors, or why there is none. */
function read(adapter: LintAdapter, result: ExecResult): ParsedOutput | Failure {
  if ("failed" in result) return { message: clean(result.failed) };
  const ok = adapter.okCodes.includes(result.code);
  try {
    const parsed = adapter.parse(result.stdout);
    // An exit code of a failed run is never clean, whatever was printed.
    return !ok && parsed.errors.length === 0 ? exitFailure(result) : parsed;
  } catch (e) {
    if (!(e instanceof OutputError)) throw e;
    // What the linter wrote to stderr says more than the shape of what it did not print.
    return ok && result.stderr.trim() === "" ? { message: e.message } : exitFailure(result);
  }
}

const errorProblem = (tool: LintTool, error: ParsedOutput["errors"][number]): LintProblem => ({
  tool,
  message: "the linter could not check everything",
  ...linterOutput(error.path === undefined ? error.message : `${error.path}: ${error.message}`),
});

function targetsOf(realRoot: string, job: LintJob, adapter: LintAdapter): string[] {
  const rel = job.files.map((f) => posix(path.relative(job.cwd, path.join(realRoot, f))));
  return [...new Set(rel.map((f) => dotted(adapter.unit === "package" ? parentOf(f) : f)))];
}

/** The files of the job the linter did not check, or cannot be said to have checked. */
function unchecked(realRoot: string, job: LintJob, adapter: LintAdapter, parsed: ParsedOutput): string[] {
  const inJob = (file: string): string | undefined => {
    const found = repoFile(realRoot, path.resolve(job.cwd, file));
    return found !== undefined && job.files.includes(found) ? found : undefined;
  };
  const out = (parsed.ignored ?? []).flatMap((f) => inJob(f) ?? []);
  // Fewer checked than given, with no word on which: none of them is known to be checked.
  if (parsed.checked !== undefined && parsed.checked < job.files.length - out.length) return job.files;
  for (const error of parsed.errors) {
    const file = error.path === undefined ? undefined : inJob(error.path);
    // A package that did not build, or an error that names no file of the job.
    if (file === undefined || adapter.unit === "package") return job.files;
    out.push(file);
  }
  return out;
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Whether `file` is at or below `dir`, links followed. */
function below(dir: string, file: string): boolean {
  try {
    const rel = path.relative(fs.realpathSync.native(dir), fs.realpathSync.native(file));
    return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

/**
 * The file a result is about, absolute, or undefined when there is none. Cargo's paths start at the workspace root,
 * or at the package for a crate the workspace leaves out: the second is used only when the first names no file, or
 * a file outside the package that the second is inside of.
 */
function locate(job: LintJob, found: LintResult): string | undefined {
  const files = [job.base, job.cwd].map((d) => path.resolve(d, found.path)).filter(isFile);
  const dir = found.packageDir;
  return (dir === undefined ? undefined : files.find((f) => below(dir, f))) ?? files[0];
}

export type LintRun =
  /** The user has not allowed it on this machine: nothing was started. */
  | { status: "no_consent" }
  | {
      status: "ran";
      findings: LintFinding[];
      problems: LintProblem[];
      /** Files a rule covers that a linter checked (repo-relative). */
      linted: string[];
      /** Files a rule covers that no linter checked, or not every one that should have: never clean. */
      notLinted: string[];
    };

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
  const attempted = new Set<string>();
  const skipped = new Set(plan.dropped);
  const skip = (list: readonly string[]): void => {
    for (const f of list) skipped.add(f);
  };
  const realRoot = fs.realpathSync.native(root);
  for (const job of plan.jobs) {
    const adapter = LINT_ADAPTERS[job.tool];
    const targets = targetsOf(realRoot, job, adapter);
    const exec = (args: string[]): Promise<ExecResult> =>
      execLinter(job.binary, args, { ...options, env, cwd: job.cwd });
    for (const f of job.files) attempted.add(f);
    if (adapter.listArgs !== undefined) {
      const listed = await exec(adapter.listArgs(targets));
      if ("failed" in listed || listed.code !== 0) {
        const why = "failed" in listed ? { message: clean(listed.failed) } : exitFailure(listed);
        problems.push({ tool: job.tool, ...why });
        skip(job.files);
        continue;
      }
      const known = new Set(
        listed.stdout.split("\n").flatMap((l) => repoFile(realRoot, path.resolve(job.cwd, l.trim())) ?? []),
      );
      skip(job.files.filter((f) => !known.has(f)));
    }
    const parsed = read(adapter, await exec(adapter.args(targets)));
    if ("message" in parsed) {
      problems.push({ tool: job.tool, ...parsed });
      skip(job.files);
      continue;
    }
    for (const error of parsed.errors) problems.push(errorProblem(job.tool, error));
    skip(unchecked(realRoot, job, adapter, parsed));
    const wanted = new Set(job.files);
    for (const found of parsed.results) {
      const mine = rules.filter((r) => r.tool === job.tool && adapter.matches(r.rule, found));
      if (mine.length === 0) continue;
      const onDisk = locate(job, found);
      if (onDisk === undefined) {
        problems.push({
          tool: job.tool,
          message: "a recorded rule was reported on a path that is no file of the repository",
          ...linterOutput(found.path),
        });
        skip(job.files);
        continue;
      }
      // A file outside the repository (generated code) or outside what was asked for is not reported.
      const file = repoFile(realRoot, onDisk);
      if (file === undefined || !wanted.has(file)) continue;
      for (const r of mine) {
        if (!ruleAppliesTo(r, file)) continue;
        // Test and library builds report one line twice.
        findings.set(JSON.stringify([file, found.cell, found.line, r.id, found.message]), {
          path: file,
          line: found.line,
          id: r.id,
          tool: job.tool,
          rule: r.rule,
          message: r.message,
          untrusted_linter_message: clean(found.message),
          ...(found.cell === undefined ? {} : { cell: found.cell }),
        });
      }
    }
  }
  const sorted = [...findings.values()].sort(
    (a, b) =>
      a.path.localeCompare(b.path) ||
      (a.cell ?? 0) - (b.cell ?? 0) ||
      a.line - b.line ||
      a.id.localeCompare(b.id),
  );
  const clear = (f: string): boolean => attempted.has(f) && !skipped.has(f);
  return {
    status: "ran",
    findings: sorted,
    problems,
    linted: plan.covered.filter(clear),
    notLinted: plan.covered.filter((f) => !clear(f)),
  };
}

/** Why there is no verdict: the tool or the rule cannot be checked, or the check did not run. */
export interface LintUnchecked {
  status: "unsupported" | "cannot_run";
  reason: string;
  untrusted_linter_output?: string;
}

export type LintVerification =
  | { status: "verified" }
  /** `not_enabled`: the config has the rule off. `failed`: the examples do not behave as recorded. */
  | { status: "failed"; reason: string }
  /** `config`: the file that decides it, repo-relative, where there is one. */
  | { status: "not_enabled"; reason: string; config?: string }
  | LintUnchecked
  | { status: "no_consent" };

export type LintVerifyPlan =
  | LintUnchecked
  | { status: "ready"; binary: string; cwd: string; name: string; config?: string };

/** What verifying `rule` would start. Starts nothing. */
export function planVerify(root: string, rule: LintRule, options: LintOptions = {}): LintVerifyPlan {
  const { tool, examples } = rule;
  if (LINT_ADAPTERS[tool].stdinArgs === undefined)
    return { status: "unsupported", reason: `${tool} has no stdin mode that reports findings` };
  if (examples === undefined) return { status: "unsupported", reason: "the rule records no examples" };
  const realRoot = fs.realpathSync.native(root);
  const file = posix(path.normalize(examples.path));
  const known: readonly string[] =
    tool === "eslint"
      ? [...LINT_ADAPTERS[tool].extensions, ...FLAT_EXTENSIONS]
      : LINT_ADAPTERS[tool].extensions;
  if (!known.includes(path.extname(file).slice(1).toLowerCase()))
    return { status: "unsupported", reason: `${tool} does not lint ${clean(file)}` };
  // A notebook's examples would have to be whole notebooks.
  if (file.endsWith(".ipynb"))
    return { status: "unsupported", reason: "examples cannot be checked for a notebook" };
  const entry = entryOf(linterInventory(realRoot, { env: options.env ?? process.env }), tool);
  if (entry?.binary === undefined) return { status: "cannot_run", reason: missing(tool).message };
  let cwd = configDir(entry.config, parentOf(file));
  const config = entry.config.find((c) => configHome(c) === cwd);
  // The example's directory need not exist.
  cwd = upward(cwd).find((d) => isDirectory(path.join(realRoot, d))) ?? "";
  return {
    status: "ready",
    binary: path.resolve(realRoot, entry.binary),
    cwd: path.join(realRoot, cwd),
    name: dotted(posix(path.relative(path.join(realRoot, cwd), path.join(realRoot, file)))),
    ...(config === undefined ? {} : { config }),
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
  const cannot = (why: Failure): LintVerification => ({
    status: "cannot_run",
    reason: why.message,
    ...(why.untrusted_linter_output === undefined
      ? {}
      : { untrusted_linter_output: why.untrusted_linter_output }),
  });

  if (rule.tool === "eslint") {
    const printed = await exec(printConfigArgs(plan.name));
    if ("failed" in printed) return cannot({ message: clean(printed.failed) });
    if (printed.code !== 0) return cannot(exitFailure(printed));
    try {
      if (!ruleEnabled(printed.stdout, rule.rule))
        return {
          status: "not_enabled",
          reason: `${plan.config === undefined ? "ESLint (no config file)" : clean(plan.config)} has the rule off for ${clean(examples.path)}`,
          ...(plan.config === undefined ? {} : { config: plan.config }),
        };
    } catch (e) {
      if (!(e instanceof OutputError)) throw e;
      return cannot({ message: e.message });
    }
  }
  for (const [name, code, expected] of [
    ["bad", examples.bad, true],
    ["good", examples.good, false],
  ] as const) {
    const parsed = read(adapter, await exec((adapter.stdinArgs as (n: string) => string[])(plan.name), code));
    if ("message" in parsed) return cannot(parsed);
    const error = parsed.errors[0];
    if (error !== undefined)
      return cannot({ message: `the ${name} example could not be checked`, ...linterOutput(error.message) });
    if (parsed.results.some((r) => adapter.matches(rule.rule, r)) !== expected)
      return {
        status: "failed",
        reason: `the ${name} example ${expected ? "does not report" : "reports"} the rule`,
      };
  }
  return { status: "verified" };
}
