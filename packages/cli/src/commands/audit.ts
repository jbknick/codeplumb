import { computeAudit, formatAuditMarkdown, formatAuditText } from "@codeplumb/core";
import type { Command } from "commander";
import { openFresh } from "./lookup.js";
import { EXIT_OK, fail, writeStdout } from "./shared.js";

const EXIT_USAGE = 2;

export function registerAudit(program: Command): void {
  program
    .command("audit")
    .description(
      "Print a deterministic, zero-signup architecture and AI-readiness summary from local graph and rule signals (read-only, offline, zero model calls)",
    )
    .option("--json", "print the audit report as JSON")
    .option("--markdown", "print a copyable Markdown summary with a README badge snippet")
    .action(async (opts: { json?: boolean; markdown?: boolean }) => {
      try {
        if (opts.json === true && opts.markdown === true) {
          process.stderr.write("codeplumb: choose either --json or --markdown\n");
          process.exitCode = EXIT_USAGE;
          return;
        }
        const { paths, store } = await openFresh(process.cwd());
        try {
          const report = computeAudit(store, paths);
          if (opts.json) writeStdout(`${JSON.stringify(report, null, 2)}\n`);
          else if (opts.markdown) writeStdout(formatAuditMarkdown(report));
          else writeStdout(formatAuditText(report));
        } finally {
          store.close();
        }
        process.exitCode = EXIT_OK;
      } catch (err) {
        process.exitCode = fail(err);
      }
    });
}
