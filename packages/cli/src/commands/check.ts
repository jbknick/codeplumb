import fs from "node:fs";
import type { Command } from "commander";
import {
  CheckFailure,
  CheckUsageError,
  failedReport,
  formatJson,
  formatSarif,
  formatText,
  oneLine,
  runCheck,
} from "../check/run.js";
import { writeStdout } from "./shared.js";

const FORMATS = ["text", "json", "sarif"] as const;
type Format = (typeof FORMATS)[number];

/** Exit codes (spec section 14, Gate exit codes): 0 no blocking finding or a CodePlumb failure, 1 a blocking finding, 2 usage or an `--output` file that cannot be written. */
const EXIT_BLOCKING = 1;
const EXIT_USAGE = 2;

interface CheckFlags {
  base?: string;
  policyFrom?: string;
  format?: string;
  json?: boolean;
  sarif?: boolean;
  output?: string;
  files?: string[];
}

/** The output format the flags ask for; a CheckUsageError for an unknown one or two different ones. */
function formatOf(o: CheckFlags): Format {
  const asked = new Set<string>();
  if (o.format !== undefined) asked.add(o.format);
  if (o.json === true) asked.add("json");
  if (o.sarif === true) asked.add("sarif");
  if (asked.size > 1) throw new CheckUsageError("choose one output format");
  const f = [...asked][0] ?? "text";
  if (!(FORMATS as readonly string[]).includes(f))
    throw new CheckUsageError(`unknown format: ${f} (use text, json or sarif)`);
  return f as Format;
}

export function registerCheck(program: Command): void {
  program
    .command("check")
    .exitOverride((e) => process.exit(e.exitCode === 0 ? 0 : EXIT_USAGE))
    .description(
      "Run the turn-end checks (boundaries, new cycles, duplicates, suppressions, undeclared imports, and the size of large files when rules.json turns it on) over the diff from the base branch, with the policy read from the base commit; text, JSON or SARIF 2.1.0 output. Exits 1 when a finding blocks (rules.json at the base sets its rule to block)",
    )
    .option(
      "--base <ref>",
      "compare with this branch, tag or commit (default: check.base, else main or master)",
    )
    .option(
      "--policy-from <ref>",
      "read rules.json and the other policy files at exactly this commit (default: the base commit)",
    )
    .option("--format <format>", "text, json or sarif")
    .option("--json", "short for --format json")
    .option("--sarif", "short for --format sarif")
    .option("--output <file>", "write the report to this file instead of stdout")
    .option("--files <paths...>", "check these files instead of the files that differ from the base")
    .action(async (opts: CheckFlags, cmd: Command) => {
      let format: Format;
      try {
        format = formatOf(opts);
      } catch (err) {
        process.stderr.write(`codeplumb: ${err instanceof Error ? err.message : String(err)}\n`);
        process.exitCode = EXIT_USAGE;
        return;
      }
      // An --output that cannot be written is a usage error, found before the analysis runs (append: nothing is cut).
      // A file this pre-check created is removed again when the run ends without a report to put in it.
      let created = false;
      const discard = (): void => {
        if (!created || opts.output === undefined) return;
        try {
          fs.unlinkSync(opts.output);
        } catch {
          // already gone
        }
      };
      if (opts.output !== undefined) {
        try {
          created = !fs.existsSync(opts.output);
          fs.closeSync(fs.openSync(opts.output, "a"));
        } catch (err) {
          process.stderr.write(`codeplumb: cannot write ${opts.output}: ${oneLine(err)}\n`);
          process.exitCode = EXIT_USAGE;
          return;
        }
      }
      const version = cmd.parent?.version() ?? "0.0.0";
      const render = (r: Parameters<typeof formatJson>[0]): string =>
        format === "json" ? formatJson(r) : format === "sarif" ? formatSarif(r, version) : formatText(r);
      let report: Parameters<typeof formatJson>[0];
      try {
        report = await runCheck(process.cwd(), {
          ...(opts.base === undefined ? {} : { base: opts.base }),
          ...(opts.policyFrom === undefined ? {} : { policyFrom: opts.policyFrom }),
          ...(opts.files === undefined ? {} : { files: opts.files }),
        });
      } catch (err) {
        if (err instanceof CheckUsageError) {
          process.stderr.write(`codeplumb: ${err.message}\n`);
          process.exitCode = EXIT_USAGE;
          discard();
          return;
        }
        // Fail open: a CodePlumb failure never fails the job.
        const why = oneLine(err);
        report = failedReport(why, err instanceof CheckFailure ? err.partial : {});
        process.stderr.write(`codeplumb: check failed (fail open): ${why}\n`);
      }
      let text: string;
      try {
        text = render(report);
      } catch (err) {
        process.stderr.write(`codeplumb: check failed (fail open): ${oneLine(err)}\n`);
        process.exitCode = 0;
        discard();
        return;
      }
      if (opts.output !== undefined) {
        // A report that cannot be saved is an error, not a fail-open: the job would otherwise go on without it.
        try {
          fs.writeFileSync(opts.output, text);
        } catch (err) {
          process.stderr.write(`codeplumb: cannot write ${opts.output}: ${oneLine(err)}\n`);
          process.exitCode = EXIT_USAGE;
          discard();
          return;
        }
      } else if (text !== "") writeStdout(text);
      process.exitCode = report.blocking > 0 ? EXIT_BLOCKING : 0;
    });
}
