import { execFileSync } from "node:child_process";
import {
  buildOriginReport,
  type OriginDeps,
  OriginError,
  parseRange,
  plainText,
  renderOriginJson,
  renderOriginText,
  reviewDiff,
  reviewImpact,
  reviewWorkingTree,
} from "@codeplumb/core";
import type { Command } from "commander";
import { openFresh } from "./lookup.js";
import { EXIT_ERROR, EXIT_OK, fail, writeStdout } from "./shared.js";

/** Exit code of a command line that cannot be run as given. */
const EXIT_USAGE = 2;
const PR_RE = /^[1-9]\d{0,8}$/;
const MAX_SECONDS_LIMIT = 600;
const DEFAULT_MAX_SECONDS = 120;
const TITLE_MAX = 200;

interface Options {
  pr?: string;
  base?: string;
  head?: string;
  title?: string;
  working?: boolean;
  json?: boolean;
  all?: boolean;
  maxSeconds?: string;
  timings?: boolean;
  headIsCheckout?: boolean;
}

/** One line on stderr naming the problem and the next step, for each way the report can fail. */
export function originErrorMessage(err: OriginError): string {
  const detail = plainText(err.message);
  switch (err.code) {
    case "shallow_clone":
      return "bug origin needs the full git history: run git fetch --unshallow (in CI, set fetch-depth: 0)";
    case "stale_index":
      return "the index is not at HEAD: run codeplumb heal, then try again";
    case "head_mismatch":
      return `${detail}; check out the fix head, or pass --head-is-checkout when the checkout is a merge of it`;
    case "git_too_old":
      return `bug origin needs git 2.30 or newer: upgrade git (${detail})`;
    case "unsupported_object_format":
      return "bug origin supports repositories that use SHA-1 object names only";
    case "git_output_too_large":
      return `git printed more output than bug origin reads: try a smaller range (${detail})`;
    case "git_timeout":
      return `a git call timed out: try again, or give --max-seconds more time (${detail})`;
    case "bad_ref":
      return `${detail}; check the range, the commit names and --pr`;
    case "git_failed":
      return `${detail}; run the same git command by hand to see why it failed`;
  }
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 16 * 1024 * 1024,
  });
}

/** True when the clone lacks the full history (checked before the index is touched). */
function isShallow(cwd: string): boolean {
  try {
    return git(cwd, ["rev-parse", "--is-shallow-repository"]).trim() === "true";
  } catch {
    return false;
  }
}

/** The commit of the current history that merged pull request `n`: `... (#n)` as a subject, or `Merge pull request #n`. */
function findMerge(cwd: string, n: number): { sha: string; title: string } | undefined {
  const out = git(cwd, [
    "log",
    "-E",
    `--grep=\\(#${n}\\)$`,
    `--grep=^Merge pull request #${n}( |$)`,
    "-n",
    "200",
    "--format=%H%x1f%s%x1f%b%x1e",
    "HEAD",
    "--",
  ]);
  for (const rec of out.split("\x1e")) {
    const [sha, subject, body] = rec.replace(/^\n/, "").split("\x1f");
    if (sha === undefined || subject === undefined) continue;
    const suffix = ` (#${n})`;
    if (subject.endsWith(suffix)) return { sha, title: subject.slice(0, -suffix.length) };
    if (subject.startsWith(`Merge pull request #${n} `) || subject === `Merge pull request #${n}`) {
      const first = (body ?? "").split("\n").find((l) => l.trim() !== "");
      return { sha, title: first ?? subject };
    }
  }
  return undefined;
}

function usage(message: string): number {
  process.stderr.write(`codeplumb: ${message}\n`);
  return EXIT_USAGE;
}

function parseMaxSeconds(raw: string | undefined): number | undefined {
  if (raw === undefined) return DEFAULT_MAX_SECONDS;
  if (!/^\d{1,3}$/.test(raw)) return undefined;
  const n = Number(raw);
  return n >= 1 && n <= MAX_SECONDS_LIMIT ? n : undefined;
}

export function registerOrigin(program: Command): void {
  program
    .command("origin [range]")
    // A command line commander cannot parse (unknown option, missing value) is a usage error here: exit 2, not 1.
    .exitOverride((e) => process.exit(e.exitCode === 0 ? EXIT_OK : EXIT_USAGE))
    .description(
      "Print the likely and possible causes of a bug fix (<base>...<head>, --pr <n> or --working) from git history and the index, with no model and no network; --json prints the report as JSON",
    )
    .option(
      "--pr <n>",
      "the fix is pull request <n>: found in this clone's history unless --base and --head are given",
    )
    .option("--base <sha>", "with --pr: the pull request's base commit")
    .option("--head <sha>", "with --pr: the pull request's head commit")
    .option("--title <text>", "with --pr: the pull request's title")
    .option("--working", "the fix is the uncommitted work in the working tree (against HEAD)")
    .option("--json", "print the report as JSON on stdout (the same bytes on every run)")
    .option("--all", "list every possible cause, not only the first few")
    .option(
      "--max-seconds <n>",
      `time the history phase may take, 1 to ${MAX_SECONDS_LIMIT}`,
      String(DEFAULT_MAX_SECONDS),
    )
    .option("--timings", "print the time of each phase on stderr (stdout is unchanged)")
    .option(
      "--head-is-checkout",
      "the checkout is a merge of the fix head (CI), so do not require HEAD to be the fix head",
    )
    .action(async (range: string | undefined, opts: Options) => {
      try {
        const forms = [range !== undefined, opts.pr !== undefined, opts.working === true].filter(
          Boolean,
        ).length;
        if (forms !== 1) {
          process.exitCode = usage("give exactly one of <base>...<head>, --pr <n> or --working");
          return;
        }
        if (
          opts.pr === undefined &&
          (opts.base !== undefined || opts.head !== undefined || opts.title !== undefined)
        ) {
          process.exitCode = usage("--base, --head and --title go with --pr");
          return;
        }
        if ((opts.base === undefined) !== (opts.head === undefined)) {
          process.exitCode = usage("give --base and --head together");
          return;
        }
        if (opts.pr !== undefined && !PR_RE.test(opts.pr)) {
          process.exitCode = usage(`invalid pull request number: ${plainText(opts.pr)}`);
          return;
        }
        const maxSeconds = parseMaxSeconds(opts.maxSeconds);
        if (maxSeconds === undefined) {
          process.exitCode = usage(`--max-seconds must be a whole number from 1 to ${MAX_SECONDS_LIMIT}`);
          return;
        }
        let refs: { base: string; head: string | null };
        if (range !== undefined) {
          try {
            refs = parseRange(range);
          } catch {
            process.exitCode = usage("expected <base>...<head>");
            return;
          }
        } else {
          refs = { base: "HEAD", head: null };
        }

        const cwd = process.cwd();
        if (isShallow(cwd)) {
          process.stderr.write(`codeplumb: ${originErrorMessage(new OriginError("shallow_clone", ""))}\n`);
          process.exitCode = EXIT_ERROR;
          return;
        }
        const { paths, store } = await openFresh(cwd);
        try {
          let fix: { kind: "pr" | "range" | "working"; pr: number | null; untrusted_title: string | null };
          if (range !== undefined) fix = { kind: "range", pr: null, untrusted_title: null };
          else if (opts.working === true) fix = { kind: "working", pr: null, untrusted_title: null };
          else {
            const n = Number(opts.pr);
            if (opts.base !== undefined && opts.head !== undefined) {
              refs = { base: opts.base, head: opts.head };
              fix = {
                kind: "pr",
                pr: n,
                untrusted_title: opts.title === undefined ? null : opts.title.slice(0, TITLE_MAX),
              };
            } else {
              const found = findMerge(paths.root, n);
              if (found === undefined) {
                process.stderr.write(
                  `codeplumb: pull request ${n} is not in this clone's history; pass a range or --base and --head\n`,
                );
                process.exitCode = EXIT_ERROR;
                return;
              }
              refs = { base: `${found.sha}^1`, head: found.sha };
              fix = {
                kind: "pr",
                pr: n,
                untrusted_title: (opts.title ?? found.title).slice(0, TITLE_MAX),
              };
            }
          }

          // The consumers of what the fix changed, as context. A failure here is left to `buildOriginReport`, which
          // names it (a shallow clone, a bad ref) with its own error.
          let context: { direct: number; potential: number } | null = null;
          try {
            const diff =
              refs.head === null
                ? await reviewWorkingTree(paths, refs.base)
                : await reviewDiff(paths, refs.base, refs.head);
            const impact = await reviewImpact(paths, store, diff);
            const at = (h: number): number => impact.callersByHop.find((c) => c.hop === h)?.ids.length ?? 0;
            context = { direct: at(1), potential: at(2) + at(3) };
          } catch {
            context = null;
          }

          const deps: OriginDeps = {};
          if (opts.timings === true)
            deps.onTiming = (name, ms) => process.stderr.write(`timing ${name} ${Math.round(ms)} ms\n`);
          const report = await buildOriginReport(
            {
              paths,
              store,
              base: refs.base,
              head: refs.head,
              ...(opts.headIsCheckout === true ? { headIsCheckout: true } : {}),
              fix,
              cliVersion: program.version() ?? "unknown",
              maxSeconds,
              context,
            },
            deps,
          );
          writeStdout(
            opts.json === true
              ? renderOriginJson(report)
              : renderOriginText(report, { all: opts.all === true }),
          );
          process.exitCode = EXIT_OK;
        } finally {
          store.close();
        }
      } catch (err) {
        if (err instanceof OriginError) {
          process.stderr.write(`codeplumb: ${originErrorMessage(err)}\n`);
          process.exitCode = EXIT_ERROR;
        } else process.exitCode = fail(err);
      }
    });
}
