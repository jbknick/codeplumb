import {
  buildLocalCounts,
  type DriftCounts,
  installId,
  loadConfig,
  loadRules,
  markStale,
  readCatches,
  resolvePaths,
  serializeDriftCounts,
  teamCountsOn,
} from "@codeplumb/core";
import type { Command } from "commander";
import { EXIT_OK, fail, writeStdout } from "./shared.js";

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
/** A bad option value (as opposed to a failure of the command). */
const EXIT_USAGE = 2;

/** The rows of the text report: these four always, then `imports` and `other` when one of their numbers is above 0. */
const ALWAYS = ["crossings", "cycles", "duplicates", "suppressions"] as const;
const SOMETIMES = ["imports", "other"] as const;

const line = (
  check: string,
  caught: number | string,
  fixed: number | string,
  stale: number | string,
): string =>
  check.padEnd(14) + String(caught).padStart(6) + String(fixed).padStart(7) + String(stale).padStart(7);

/** The text report of `codeplumb report counts`: the table, then the footer line. Every number sums the payload's rows. */
export function formatCounts(payload: DriftCounts, countsOn: boolean): string {
  const sum = (check: string, event: string): number =>
    payload.rows.reduce((n, r) => (r.check === check && r.event === event ? n + r.count : n), 0);
  const rows = [...ALWAYS, ...SOMETIMES]
    .map((check) => ({
      check,
      caught: sum(check, "caught"),
      fixed: sum(check, "fixed"),
      stale: sum(check, "stale"),
    }))
    .filter(
      (r) => (ALWAYS as readonly string[]).includes(r.check) || r.caught > 0 || r.fixed > 0 || r.stale > 0,
    );
  const state = countsOn ? "on" : "off";
  return `${[
    line("CHECK", "CAUGHT", "FIXED", "STALE"),
    ...rows.map((r) => line(r.check, r.caught, r.fixed, r.stale)),
    `Month: ${payload.month}. Local counts are ${state} for this machine (team.counts). Nothing is sent by this command.`,
  ].join("\n")}\n`;
}

export function registerReport(program: Command): void {
  const report = program.command("report").description("Local reports built from the catch log (no network)");
  report
    .command("counts")
    .description(
      "This month's counts of what the turn-end check caught; --dry-run prints exactly the bytes a send would use. Nothing is sent",
    )
    .option("--month <YYYY-MM>", "the UTC month (default: this month)")
    .option("--dry-run", "print the compact JSON request body and nothing else")
    .option("--json", "print the payload as JSON")
    .action((opts: { month?: string; dryRun?: boolean; json?: boolean }) => {
      try {
        const month = opts.month ?? new Date().toISOString().slice(0, 7);
        if (!MONTH.test(month)) {
          process.stderr.write("codeplumb: --month must be YYYY-MM\n");
          process.exitCode = EXIT_USAGE;
          return;
        }
        const paths = resolvePaths(process.cwd());
        const countsOn = teamCountsOn(loadConfig(paths));
        markStale(paths.logsDir);
        const entries = readCatches(paths.logsDir);
        const plain = opts.dryRun !== true && opts.json !== true;
        const payload = buildLocalCounts({
          month,
          // The table shows no install id, so a plain run does not create the id file.
          install: plain ? "0".repeat(16) : installId(),
          entries,
          rules: loadRules(paths.root).rules,
        });
        if (plain) {
          writeStdout(formatCounts(payload, countsOn));
        } else {
          if (!countsOn) process.stderr.write("team.counts is off: nothing is sent\n");
          writeStdout(
            opts.dryRun === true
              ? `${serializeDriftCounts(payload)}\n`
              : `${JSON.stringify(payload, null, 2)}\n`,
          );
        }
        process.exitCode = EXIT_OK;
      } catch (err) {
        process.exitCode = fail(err);
      }
    });
}
