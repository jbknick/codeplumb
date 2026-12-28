/**
 * `codeplumb rules lint` (spec section 14, "Lint rules"). Linters are code of the repository, so the user is asked
 * once per repository on each machine before the first run; only a yes typed at a terminal is stored.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import {
  type CodePlumbPaths,
  cleanUntrustedText,
  grantLintConsent,
  hasLintConsent,
  type LintReceiptResult,
  type LintRule,
  lintConsentPath,
  lintContentHash,
  linterInventory,
  lintStateHash,
  loadRules,
  plainText,
  planLint,
  planVerify,
  resolvePaths,
  runLint,
  verifyLintRule,
  writeLintReceipt,
} from "@codeplumb/core";
import { logLintRun } from "../hooks/catchLog.js";
import { writeStdout } from "./shared.js";

/** 0 clean, 1 with findings, 2 when a tool could not run (and for every other error: nothing was checked). */
export const LINT_CLEAN = 0;
export const LINT_FINDINGS = 1;
export const LINT_NOT_RUN = 2;

export interface LintCliOptions {
  changed?: boolean;
  files?: string[];
  rule?: string;
  verify?: string;
  json?: boolean;
}

export interface LintPrompt {
  /** A person can read the question and type the answer. */
  interactive: boolean;
  /** The line typed, or "" when the input ends. */
  ask(question: string): Promise<string>;
}

export function terminalPrompt(): LintPrompt {
  return {
    interactive: process.stdin.isTTY === true && process.stderr.isTTY === true,
    ask: (question) =>
      new Promise((resolve) => {
        const rl = createInterface({ input: process.stdin, output: process.stderr });
        rl.once("close", () => resolve(""));
        rl.question(question, (answer) => {
          resolve(answer);
          rl.close();
        });
      }),
  };
}

const clean = (text: string): string => cleanUntrustedText(plainText(text), 300).replace(/\s+/g, " ");

/** What a linter printed, marked as such on its line. */
const quoted = (output: string | undefined): string =>
  output === undefined ? "" : `; untrusted linter output: ${JSON.stringify(plainText(output))}`;

function note(line: string): void {
  process.stderr.write(`codeplumb: ${line}\n`);
}

/** True when linters may run in `root`: an earlier yes, or one typed now. */
async function allowed(
  root: string,
  linters: readonly { tool: string; binary: string }[],
  prompt: LintPrompt,
): Promise<boolean> {
  if (hasLintConsent(root)) return true;
  if (!prompt.interactive) {
    note(
      `nothing was run. A linter and its config are code of this repository, so CodePlumb asks once per repository on each machine before running one, and only a yes typed at a terminal counts. Run "codeplumb rules lint" in a terminal in ${clean(root)} to answer.`,
    );
    return false;
  }
  const lines = [...new Set(linters.map((l) => `  ${l.tool}: ${clean(l.binary)}`))];
  if (linters.some((l) => l.tool === "clippy"))
    lines.push(
      "Clippy builds the project: it runs its build scripts and procedural macros, and writes target/ and maybe Cargo.lock.",
    );
  const answer = await prompt.ask(
    [
      "CodePlumb is about to run linters in this repository:",
      ...lines,
      "A linter and its config are code of the repository. They run with your permissions and environment.",
      "A yes covers every later run in this folder without asking, also one started by an agent or a script; other linters than those listed; and any code that a pull, a branch or a checked-out pull request brings in. Allow it only for a repository you trust.",
      `Allow CodePlumb to run linters in ${clean(root)} on this machine? [y/N] `,
    ].join("\n"),
  );
  if (!/^\s*y(es)?\s*$/i.test(answer)) {
    note("nothing was run.");
    return false;
  }
  grantLintConsent(root);
  note(`your answer is stored in ${lintConsentPath()}; delete the entry there to take it back.`);
  return true;
}

function git(root: string, args: string[]): string[] {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  })
    .split("\0")
    .filter((f) => f !== "");
}

/** The files that differ from `HEAD`, plus untracked ones; every file in a repository with no commit. */
function changedFiles(root: string): string[] {
  let changed: string[];
  try {
    changed = git(root, ["diff", "--name-only", "-z", "--no-renames", "HEAD", "--"]);
  } catch {
    changed = git(root, ["ls-files", "-z", "--cached"]);
  }
  return [...changed, ...git(root, ["ls-files", "-z", "--others", "--exclude-standard"])];
}

/** `--files` as repo-relative paths. */
function namedFiles(root: string, cwd: string, files: readonly string[]): string[] {
  return files.map((f) => {
    let rel: string;
    try {
      const real = fs.realpathSync.native(path.resolve(cwd, f));
      if (!fs.statSync(real).isFile()) throw new Error();
      rel = path.relative(root, real);
    } catch {
      throw new Error(`--files: not a file: ${clean(f)}`);
    }
    if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel))
      throw new Error(`--files: outside the repository: ${clean(f)}`);
    return rel.split(path.sep).join("/");
  });
}

function findRule(rules: readonly LintRule[], id: string): LintRule {
  const found = rules.find((r) => r.id === id);
  if (found === undefined) throw new Error(`Unknown lint rule: ${clean(id)}`);
  return found;
}

async function verify(root: string, rule: LintRule, json: boolean, prompt: LintPrompt): Promise<number> {
  const plan = planVerify(root, rule);
  if (plan.status === "ready" && !(await allowed(root, [{ tool: rule.tool, binary: plan.binary }], prompt)))
    return LINT_NOT_RUN;
  const result = await verifyLintRule(root, rule);
  if (result.status === "no_consent") return LINT_NOT_RUN;
  const reason = "reason" in result ? result.reason : undefined;
  if (json) writeStdout(`${JSON.stringify({ id: rule.id, ...result }, null, 2)}\n`);
  else {
    const output = "untrusted_linter_output" in result ? result.untrusted_linter_output : undefined;
    const why = reason === undefined ? "" : ` (${plainText(reason)})`;
    writeStdout(`${rule.id}: ${result.status}${why}${quoted(output)}\n`);
  }
  if (result.status === "verified") return LINT_CLEAN;
  return result.status === "failed" || result.status === "not_enabled" ? LINT_FINDINGS : LINT_NOT_RUN;
}

/**
 * The receipt of a `--changed` run of every rule, taken before the run so that it holds what was linted. Returns a
 * function that writes it. A file that no linter checked is `unavailable`, never `clean`: the Stop hook then does not
 * ask for that content again.
 */
function receiptFor(paths: CodePlumbPaths, rules: readonly LintRule[], covered: readonly string[]) {
  const hash = lintStateHash(paths.root, rules, linterInventory(paths.root, { languages: false }));
  const contents = covered.map((f) => [f, lintContentHash(paths.root, f)] as const);
  return (resultOf: (file: string) => LintReceiptResult): void => {
    const files = Object.fromEntries(
      contents.flatMap(([f, content]) =>
        content === undefined ? [] : [[f, { content, result: resultOf(f) }]],
      ),
    );
    if (Object.keys(files).length === 0) return;
    try {
      writeLintReceipt(paths.dataDir, { version: 1, repo: paths.repo, hash, files });
    } catch (err) {
      note(`the result was not recorded: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
}

async function lint(o: LintCliOptions, cwd: string, prompt: LintPrompt): Promise<number> {
  const paths = resolvePaths(cwd);
  const root = paths.root;
  const { rules, errors } = loadRules(root);
  if (errors[0] !== undefined) throw new Error(errors[0]);
  const all = rules.lint ?? [];
  if (o.verify !== undefined) {
    if (o.files !== undefined || o.changed === true || o.rule !== undefined)
      throw new Error("--verify goes with --json only");
    return verify(root, findRule(all, o.verify), o.json === true, prompt);
  }
  if (o.files !== undefined && o.changed === true) throw new Error("Give --changed or --files, not both");
  const picked = o.rule === undefined ? all : [findRule(all, o.rule)];
  const files = o.files === undefined ? changedFiles(root) : namedFiles(root, cwd, o.files);
  const plan = planLint(root, picked, files);
  // Only a run of every rule over the changed files speaks for them to the Stop hook.
  const receipt =
    o.files === undefined && o.rule === undefined && all.length > 0
      ? receiptFor(paths, all, plan.covered)
      : undefined;
  if (plan.jobs.length > 0 && !(await allowed(root, plan.jobs, prompt))) {
    receipt?.(() => "unavailable");
    return LINT_NOT_RUN;
  }
  const run = await runLint(root, picked, files);
  if (run.status === "no_consent") return LINT_NOT_RUN;
  const { findings, problems, linted, notLinted } = run;
  const unchecked = new Set(notLinted);
  const found = new Set(findings.map((f) => f.path));
  receipt?.((f) => (unchecked.has(f) ? "unavailable" : found.has(f) ? "findings" : "clean"));
  if (o.rule === undefined)
    logLintRun(paths.logsDir, findings, linted, paths.workspace.file === null ? undefined : paths.repo);
  if (o.json) writeStdout(`${JSON.stringify({ findings, problems, linted, notLinted }, null, 2)}\n`);
  else {
    const out = findings.map((f) => {
      const cell = f.cell === undefined ? "" : ` (notebook cell ${f.cell})`;
      return `${plainText(f.path)}:${f.line} ${f.id} ${clean(f.message)}${cell}`;
    });
    // With nothing linted and files left out, "No findings." would read as clean.
    if (out.length === 0 && problems.length === 0 && (linted.length > 0 || notLinted.length === 0))
      out.push(all.length === 0 ? "No lint rules in .codeplumb/rules.json." : "No findings.");
    if (notLinted.length > 0)
      out.push(`not linted: ${notLinted.length} file${notLinted.length === 1 ? "" : "s"}`);
    if (out.length > 0) writeStdout(`${out.join("\n")}\n`);
  }
  for (const p of problems)
    note(`${p.tool} could not run: ${plainText(p.message)}${quoted(p.untrusted_linter_output)}`);
  if (problems.length > 0) return LINT_NOT_RUN;
  return findings.length > 0 ? LINT_FINDINGS : LINT_CLEAN;
}

/** Returns the process exit code. */
export async function runRulesLint(
  o: LintCliOptions,
  cwd: string = process.cwd(),
  prompt: LintPrompt = terminalPrompt(),
): Promise<number> {
  try {
    return await lint(o, cwd, prompt);
  } catch (err) {
    note(err instanceof Error ? err.message : String(err));
    return LINT_NOT_RUN;
  }
}
