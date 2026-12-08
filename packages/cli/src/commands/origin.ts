import { existsSync } from "node:fs";
import {
  buildOriginReport,
  isShallowClone,
  type OriginDeps,
  OriginError,
  type OriginRequest,
  originErrorMessage,
  parseRange,
  plainText,
  renderOriginJson,
  renderOriginText,
  resolveOriginRequest,
  resolvePaths,
} from "@codeplumb/core";
import type { Command } from "commander";
import { openFresh } from "./lookup.js";
import { EXIT_ERROR, EXIT_OK, fail, writeStdout } from "./shared.js";

/** Exit code of a command line that cannot be run as given. */
const EXIT_USAGE = 2;
const PR_RE = /^[1-9]\d{0,8}$/;
const MAX_SECONDS_LIMIT = 600;
const DEFAULT_MAX_SECONDS = 120;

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

export { originErrorMessage };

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
    .configureOutput({ writeErr: (text) => process.stderr.write(`${plainText(text)}\n`) })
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
        let request: OriginRequest;
        if (range !== undefined) {
          try {
            request = { form: "range", ...parseRange(range) };
          } catch {
            process.exitCode = usage("expected <base>...<head>");
            return;
          }
        } else if (opts.working === true) {
          request = { form: "working" };
        } else {
          request = {
            form: "pr",
            pr: Number(opts.pr),
            ...(opts.base !== undefined && opts.head !== undefined
              ? { base: opts.base, head: opts.head }
              : {}),
            ...(opts.title === undefined ? {} : { title: opts.title }),
          };
        }

        const cwd = process.cwd();
        if (await isShallowClone(cwd)) {
          process.stderr.write(`codeplumb: ${originErrorMessage(new OriginError("shallow_clone", ""))}\n`);
          process.exitCode = EXIT_ERROR;
          return;
        }
        if (!existsSync(resolvePaths(cwd).dbPath))
          process.stderr.write("codeplumb: indexing the repository...\n");
        const { paths, store } = await openFresh(cwd);
        try {
          const { input, notes } = await resolveOriginRequest(paths, store, request, {
            cliVersion: program.version() ?? "unknown",
            maxSeconds,
            refNames: "--base and --head",
            ...(opts.headIsCheckout === true ? { headIsCheckout: true } : {}),
          });
          for (const note of notes) process.stderr.write(`codeplumb: ${note}\n`);

          const deps: OriginDeps = {};
          if (opts.timings === true)
            deps.onTiming = (name, ms) => process.stderr.write(`timing ${name} ${Math.round(ms)} ms\n`);
          const report = await buildOriginReport(input, deps);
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
