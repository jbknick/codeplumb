import fs from "node:fs";
import type { Command } from "commander";
import { CheckUsageError, formatJson, formatSarif, formatText, runCheck } from "../check/run.js";
import { writeStdout } from "./shared.js";

const FORMATS = ["text", "json", "sarif"] as const;
type Format = (typeof FORMATS)[number];

/** Findings are advice: exit 0 whatever is found; exit 2 only for a usage or internal error. */
const EXIT_CHECK_ERROR = 2;

export function registerCheck(program: Command): void {
  program
    .command("check")
    .exitOverride((e) => process.exit(e.exitCode === 0 ? 0 : EXIT_CHECK_ERROR))
    .description(
      "Run the turn-end checks (boundaries, new cycles, duplicates, suppressions, undeclared imports) over the diff from the base branch; text, JSON or SARIF 2.1.0 output. Always exits 0 for findings",
    )
    .option(
      "--base <ref>",
      "compare with this branch, tag or commit (default: check.base, else main or master)",
    )
    .option("--format <format>", "text, json or sarif", "text")
    .option("--output <file>", "write the report to this file instead of stdout")
    .option("--files <paths...>", "check these files instead of the files that differ from the base")
    .action(
      async (opts: { base?: string; format: string; output?: string; files?: string[] }, cmd: Command) => {
        try {
          if (!(FORMATS as readonly string[]).includes(opts.format))
            throw new CheckUsageError(`unknown format: ${opts.format} (use text, json or sarif)`);
          const format = opts.format as Format;
          const report = await runCheck(process.cwd(), {
            ...(opts.base === undefined ? {} : { base: opts.base }),
            ...(opts.files === undefined ? {} : { files: opts.files }),
          });
          const text =
            format === "json"
              ? formatJson(report)
              : format === "sarif"
                ? formatSarif(report, cmd.parent?.version() ?? "0.0.0")
                : formatText(report);
          if (opts.output !== undefined) fs.writeFileSync(opts.output, text);
          else writeStdout(text);
          process.exitCode = 0;
        } catch (err) {
          process.stderr.write(`codeplumb: ${err instanceof Error ? err.message : String(err)}\n`);
          process.exitCode = EXIT_CHECK_ERROR;
        }
      },
    );
}
