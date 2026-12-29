import { closeSync, constants, existsSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import {
  buildOriginReport,
  huntErrorOrigin,
  isShallowClone,
  loadConfig,
  type OriginDeps,
  OriginError,
  type OriginRequest,
  originErrorMessage,
  parseRange,
  plainText,
  renderHuntText,
  renderOriginJson,
  renderOriginText,
  resolveOriginRequest,
  resolvePaths,
  uploadOriginReport,
} from "@codeplumb/core";
import {
  type BugOriginExplanation,
  type BugOriginReport,
  BugOriginReportSchema,
  checkExplanation,
} from "@codeplumb/protocol";
import type { Command } from "commander";
import { openFresh } from "./lookup.js";
import { EXIT_ERROR, EXIT_OK, fail, writeStdout } from "./shared.js";

/** Exit code of a command line that cannot be run as given. */
const EXIT_USAGE = 2;
const PR_RE = /^[1-9]\d{0,8}$/;
const MAX_SECONDS_LIMIT = 600;
const DEFAULT_MAX_SECONDS = 120;
const MAX_TRACE_FILE_BYTES = 256 * 1024;
const DEFAULT_LOOKBACK = 30;
const MAX_LOOKBACK = 100;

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
  upload?: boolean;
  report?: string;
  explanation?: string;
  error?: string;
  traceFile?: string;
  test?: string[];
  lookback?: string;
}

function readTraceFile(file: string): { ok: true; text: string } | { ok: false; reason: string } {
  const shown = plainText(file);
  const refuse = (why: string) => ({ ok: false as const, reason: `trace file ${shown} ${why}` });
  let fd: number | undefined;
  try {
    if (!statSync(file).isFile()) return refuse("is not a regular file");
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return refuse("is not a regular file");
    const buf = Buffer.alloc(MAX_TRACE_FILE_BYTES + 1);
    let total = 0;
    while (total < buf.length) {
      const n = readSync(fd, buf, total, buf.length - total, null);
      if (n === 0) break;
      total += n;
    }
    if (total > MAX_TRACE_FILE_BYTES) return refuse("is larger than 256 KiB");
    return { ok: true, text: buf.toString("utf8", 0, total) };
  } catch {
    return refuse("cannot be read");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function parseLookback(raw: string | undefined): number | undefined {
  if (raw === undefined) return DEFAULT_LOOKBACK;
  if (!/^\d{1,3}$/.test(raw)) return undefined;
  const n = Number(raw);
  return n >= 1 && n <= MAX_LOOKBACK ? n : undefined;
}

/** A report or explanation file is read only up to this size (a report that can be uploaded is far smaller). */
const MAX_INPUT_FILE_BYTES = 1024 * 1024;

type FileRead = { ok: true; value: unknown } | { ok: false; reason: string };

/**
 * The JSON a file holds, or one plain reason. Only a regular file (after following symlinks) is read, opened without
 * waiting (a pipe with no writer does not hang), and never past the cap, whatever size the system reports for it. The
 * file's text is never repeated.
 */
function readJsonFile(file: string, what: string): FileRead {
  const shown = plainText(file);
  const refuse = (why: string): FileRead => ({ ok: false, reason: `${what} file ${shown} ${why}` });
  let fd: number | undefined;
  try {
    if (!statSync(file).isFile()) return refuse("is not a regular file");
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return refuse("is not a regular file");
    const buf = Buffer.alloc(MAX_INPUT_FILE_BYTES + 1);
    let total = 0;
    while (total < buf.length) {
      const n = readSync(fd, buf, total, buf.length - total, null);
      if (n === 0) break;
      total += n;
    }
    if (total > MAX_INPUT_FILE_BYTES) return refuse("is larger than 1 MiB");
    return { ok: true, value: JSON.parse(buf.toString("utf8", 0, total)) };
  } catch (err) {
    return refuse(err instanceof SyntaxError ? "is not valid JSON" : "cannot be read");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** An explanation file checked against the report: the explanation, or the reason it is refused. */
async function checkedExplanation(
  report: BugOriginReport,
  value: unknown,
  file: string,
): Promise<{ ok: true; explanation: BugOriginExplanation } | { ok: false; reason: string }> {
  const checked = await checkExplanation(report, value);
  if (checked.ok) return { ok: true, explanation: checked.explanation };
  const codes = [...new Set(checked.errors.map((e) => e.code))].slice(0, 5).join(", ");
  return { ok: false, reason: `explanation file ${plainText(file)} does not fit the report (${codes})` };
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
      "Print the likely and possible causes of a bug fix (<base>...<head>, --pr <n> or --working) from git history and the index, with no model and no network (only --upload sends the report of a pull request, to your linked team server); --json prints the report as JSON",
    )
    .option(
      "--pr <n>",
      "the fix is pull request <n>: found in this clone's history unless --base and --head are given",
    )
    .option("--base <sha>", "with --pr: the pull request's base commit")
    .option(
      "--head <sha>",
      "with --pr: the pull request's head commit; with --report: refuse a report of another head",
    )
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
      "--upload",
      "with --pr: send the report to the linked team server afterward (stdout is unchanged; a failure prints one line on stderr and never changes the exit code)",
    )
    .option(
      "--report <file>",
      "with --pr and --upload: send this report file instead of building one (--head <sha> checks its head)",
    )
    .option("--explanation <file>", "with --upload: attach this explanation file, checked against the report")
    .option(
      "--head-is-checkout",
      "the checkout is a merge of the fix head (CI), so do not require HEAD to be the fix head",
    )
    .option("--error <text>", "error-driven hunt: runtime error message or stack trace text")
    .option("--trace-file <file>", "error-driven hunt: read stack trace text from a file (max 256 KiB)")
    .option(
      "--test <path>",
      "error-driven hunt: failing test path (repeatable)",
      (value: string, prev: string[] = []) => [...prev, value],
      [],
    )
    .option(
      "--lookback <n>",
      `error-driven hunt: recent commits to intersect (1 to ${MAX_LOOKBACK})`,
      String(DEFAULT_LOOKBACK),
    )
    .action(async (range: string | undefined, opts: Options) => {
      try {
        const huntMode =
          opts.error !== undefined || opts.traceFile !== undefined || (opts.test?.length ?? 0) > 0;
        const fixForms = [range !== undefined, opts.pr !== undefined, opts.working === true].filter(
          Boolean,
        ).length;
        if (huntMode) {
          if (
            fixForms > 0 ||
            opts.upload === true ||
            opts.report !== undefined ||
            opts.explanation !== undefined ||
            opts.base !== undefined ||
            opts.head !== undefined ||
            opts.title !== undefined
          ) {
            process.exitCode = usage(
              "do not mix --error, --trace-file or --test with <base>...<head>, --pr, --working or --upload",
            );
            return;
          }
          const lookback = parseLookback(opts.lookback);
          if (lookback === undefined) {
            process.exitCode = usage(`--lookback must be a whole number from 1 to ${MAX_LOOKBACK}`);
            return;
          }
          const errorParts: string[] = [];
          if (opts.error !== undefined) errorParts.push(opts.error);
          if (opts.traceFile !== undefined) {
            const read = readTraceFile(opts.traceFile);
            if (!read.ok) {
              process.stderr.write(`codeplumb: ${read.reason}\n`);
              process.exitCode = EXIT_ERROR;
              return;
            }
            errorParts.push(read.text);
          }
          const cwd = process.cwd();
          if (!existsSync(resolvePaths(cwd).dbPath))
            process.stderr.write("codeplumb: indexing the repository...\n");
          const { paths, store } = await openFresh(cwd);
          try {
            const report = huntErrorOrigin(paths, store, {
              ...(errorParts.length > 0 ? { error: errorParts.join("\n") } : {}),
              ...(opts.test && opts.test.length > 0 ? { failingTests: opts.test } : {}),
              lookback,
            });
            writeStdout(opts.json === true ? `${JSON.stringify(report, null, 2)}\n` : renderHuntText(report));
            process.exitCode = EXIT_OK;
            return;
          } finally {
            store.close();
          }
        }
        const forms = fixForms;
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
        if (opts.report === undefined && (opts.base === undefined) !== (opts.head === undefined)) {
          process.exitCode = usage("give --base and --head together");
          return;
        }
        if (opts.pr !== undefined && !PR_RE.test(opts.pr)) {
          process.exitCode = usage(`invalid pull request number: ${plainText(opts.pr)}`);
          return;
        }
        if (opts.upload !== true && (opts.report !== undefined || opts.explanation !== undefined)) {
          process.exitCode = usage("--report and --explanation go with --upload");
          return;
        }
        if (opts.upload === true && opts.pr === undefined) {
          process.exitCode = usage("--upload needs --pr");
          return;
        }
        if (opts.report !== undefined && (opts.base !== undefined || opts.title !== undefined)) {
          process.exitCode = usage("--report replaces --base and --title");
          return;
        }
        if (opts.report !== undefined && opts.head !== undefined && !/^[0-9a-f]{40}$/.test(opts.head)) {
          process.exitCode = usage("--head must be a 40-character commit id");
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
        const print = (report: BugOriginReport): void =>
          writeStdout(
            opts.json === true
              ? renderOriginJson(report)
              : renderOriginText(report, { all: opts.all === true }),
          );

        // The explanation file must be readable JSON before anything is built; it is checked against the report later.
        let explanationValue: unknown;
        if (opts.explanation !== undefined) {
          const read = readJsonFile(opts.explanation, "explanation");
          if (!read.ok) {
            process.stderr.write(`codeplumb: ${read.reason}\n`);
            process.exitCode = EXIT_ERROR;
            return;
          }
          explanationValue = read.value;
        }

        let report: BugOriginReport;
        let explanation: BugOriginExplanation | null = null;
        if (opts.report !== undefined) {
          // An existing report file: no history, no index, no build.
          const read = readJsonFile(opts.report, "report");
          const parsed = read.ok ? BugOriginReportSchema.safeParse(read.value) : undefined;
          if (!read.ok || parsed === undefined || !parsed.success) {
            const reason = read.ok
              ? `report file ${plainText(opts.report)} is not a bug-origin report`
              : read.reason;
            process.stderr.write(`codeplumb: ${reason}\n`);
            process.exitCode = EXIT_ERROR;
            return;
          }
          report = parsed.data;
          if (report.fix.kind !== "pr" || report.fix.pr !== Number(opts.pr)) {
            process.stderr.write(
              `codeplumb: report file ${plainText(opts.report)} is not the report of PR #${opts.pr}\n`,
            );
            process.exitCode = EXIT_ERROR;
            return;
          }
          if (opts.head !== undefined && report.fix.head !== opts.head) {
            process.stderr.write(
              `codeplumb: report file ${plainText(opts.report)} is not the report of head ${opts.head.slice(0, 12)}\n`,
            );
            process.exitCode = EXIT_ERROR;
            return;
          }
        } else {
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
            report = await buildOriginReport(input, deps);
          } finally {
            store.close();
          }
        }
        if (explanationValue !== undefined) {
          const checked = await checkedExplanation(report, explanationValue, opts.explanation ?? "");
          if (!checked.ok) {
            process.stderr.write(`codeplumb: ${checked.reason}\n`);
            process.exitCode = EXIT_ERROR;
            return;
          }
          explanation = checked.explanation;
        }
        // stdout is the report as without --upload; everything about the upload goes to stderr.
        print(report);
        process.exitCode = EXIT_OK;

        if (opts.upload === true) {
          let line: string;
          try {
            const paths = resolvePaths(cwd);
            const result = await uploadOriginReport(paths, loadConfig(paths), { report, explanation });
            line = result.uploaded
              ? `report uploaded (PR #${result.pr})`
              : `report not uploaded: ${result.reason}`;
          } catch {
            line = "report not uploaded: the settings could not be read";
          }
          process.stderr.write(`${line}\n`);
        }
      } catch (err) {
        if (err instanceof OriginError) {
          process.stderr.write(`codeplumb: ${originErrorMessage(err)}\n`);
          process.exitCode = EXIT_ERROR;
        } else process.exitCode = fail(err);
      }
    });
}
